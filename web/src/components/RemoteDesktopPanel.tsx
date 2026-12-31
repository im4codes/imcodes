import { KVM_TARGET_OS, type KvmTargetOs } from '@shared/kvm.js';
import { CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY } from '@shared/controlled-node-auto-unlock.js';
import { formatRemoteDesktopBytes, addTrafficBytes } from '@shared/remote-desktop-traffic.js';
import { isPlausibleServerId } from '@shared/controlled-node-host-link.js';
import { buildRemoteDesktopAppUrl } from '@shared/remote-desktop-app.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import { useTranslation } from 'react-i18next';
import {
  REMOTE_DESKTOP_ACCESS_MODE,
  REMOTE_DESKTOP_CAPABILITY,
  REMOTE_DESKTOP_COMMON_DISPLAY_MODES,
  REMOTE_DESKTOP_CONTROL_REJECTION,
  REMOTE_DESKTOP_DPI_SCALE_PERCENTS,
  REMOTE_DESKTOP_ERROR,
  REMOTE_DESKTOP_QUALITY_MAX_FPS,
  REMOTE_DESKTOP_QUALITY_MAX_HEIGHTS,
  REMOTE_DESKTOP_QUALITY_MIN_HEIGHT,
  REMOTE_DESKTOP_QUALITY_MODE,
  REMOTE_DESKTOP_QUALITY_PRIORITY,
  REMOTE_DESKTOP_ROUTE,
  REMOTE_DESKTOP_STATE,
  REMOTE_DESKTOP_STOP_ORIGIN,
  REMOTE_DESKTOP_TERMINAL_REASON,
  isRemoteDesktopExternalDisplayId,
  mapRemoteDesktopVideoPoint,
  type RemoteDesktopNormalizedPoint,
  type RemoteDesktopQualityMode,
  type RemoteDesktopQualityPreference,
} from '@shared/remote-desktop.js';
import {
  FILE_TRANSFER_DIRECTORY_CAPABILITY,
  FILE_TRANSFER_DIRECTORY_QUERY_CAPABILITY,
  FILE_TRANSFER_DIRECTORY_PATH,
  isFileTransferWellKnownDirectoryPath,
  FILE_TRANSFER_PATH_HANDLE_CAPABILITY,
} from '@shared/transport/file-transfer.js';
import {
  isPointOverRemoteDesktopOverlay,
  REMOTE_DESKTOP_OVERLAY_CLASS,
  REMOTE_DESKTOP_POINTER_OVERLAY_CLASS,
} from '../remote-desktop-pointer-overlay.js';
import {
  clientPointToRectSpace,
  clientPointToStageLocalCss,
  cssLayoutViewportSize,
  domRectToCssLayoutRect,
  resolveCssZoomMetrics,
  stageLocalCssToClientPoint,
} from '../remote-desktop-coords.js';
import { WINDOW_DRAGGING_CLASS } from './window-drag.js';
import { downloadAttachment, getApiBaseUrl, kvmAtxRequest, kvmMsdRequest, resolveExplicitTargetAccountScope } from '../api.js';
import { isHttpFileRelayDisabledError } from '../upload-error.js';
import { doesWsMatchRemoteDesktopHost } from '../ws-target-guard.js';
import { isElectronPcApp } from '../desktop-notifications.js';
import { isNative } from '../native.js';
import { getPcAppBridge, isPcAppDesktop } from '../native-platform.js';
import {
  REMOTE_DESKTOP_IME_INPUT_ATTR,
  acquireRemoteDesktopCapture,
  isProtectedRemoteDesktopShortcutChord,
  isRemoteDesktopImeInputElement,
  isRemoteDesktopLocalExcludedElement,
  releaseRemoteDesktopCapture,
  resolveFallbackChordModifiers,
  shouldCaptureRemoteDesktopForFocus,
  shouldDeferToStandaloneTabShortcut,
  shouldForwardFallbackRemoteDesktopShortcut,
  type FallbackModifierKey,
  type RemoteDesktopCaptureController,
} from '../remote-desktop-capture-coordinator.js';
import { recordPerfRender } from '../perf-render-debug.js';
import {
  canRevealSavedDownload,
  revealSavedDownload,
  savedDownloadFileHandle,
  type SavedDownloadFileHandle,
} from '../download-file-actions.js';
import { createMachineFileHandle, type MachineListItem } from '../api/machines.js';
import { MachineDirectoryWsAdapter } from '../machine-directory-ws-adapter.js';
import {
  FILE_DOWNLOAD_TRANSPORT_MODE,
  FILE_UPLOAD_TRANSPORT_MODE,
  downloadPreviewWithDirectFallback,
  isFileUploadCanceled,
  selectPreviewDownloadDestination,
  uploadFileWithDirectFallback,
  type DirectPreviewDownloadDestination,
  type FileDownloadTransportMode,
  type FileUploadTransportMode,
} from '../direct-file-transfer.js';
import { REMOTE_DESKTOP_CLIENT_ERROR, type RemoteDesktopSnapshot } from '../remote-desktop-client.js';
import { describeRemoteDesktopEncoder } from '../remote-desktop-encoder-label.js';
import {
  RemoteDesktopConnectionManager,
  remoteDesktopHostKey,
  type RemoteDesktopManagedConnection,
} from '../remote-desktop-connection-manager.js';
import {
  remoteDesktopComputerKeyChord,
  detectRemoteDesktopClipboardShortcut,
  focusRemoteDesktopMobileInput,
  isAppleControllerPlatform,
  isRemoteDesktopActivePasteShortcut,
  isRemoteDesktopImeComposingKeyEvent,
  remoteDesktopModifierKind,
  mapRemoteDesktopKeyboardEvent,
  readControllerPlatform,
  remoteDesktopCommandBridge,
  remoteDesktopMacosSpaceSwitchChord,
  REMOTE_DESKTOP_CLIPBOARD_SHORTCUT,
  remoteDesktopKeyboardAccessoryInset,
  remoteDesktopMobileShortcutKeys,
  sendRemoteDesktopChord,
  shouldForwardRemoteDesktopCopyKeystroke,
  type RemoteDesktopTargetPlatform,
  splitRemoteDesktopMobileTextEnter,
  translateRemoteDesktopShortcut,
  type RemoteDesktopComputerKeySpec,
  type RemoteDesktopMacosSpaceDirection,
} from '../remote-desktop-keyboard.js';
import { resolveRemoteDesktopSessionProfile } from '@shared/remote-desktop-platform.js';
import { formatByteRate, formatByteSize } from '../util/byte-size.js';
import { copyToClipboardWhenReady } from '../util/clipboard.js';
import type { WsClient } from '../ws-client.js';
import { openRemoteDesktopWindow } from '../remote-desktop-window.js';
import { fullscreenContainerFor, useFullscreen } from '../hooks/useFullscreen.js';
import { isMobileDevice, subscribeDeviceLayoutChange } from '../mobile-device.js';
import { keyboardLockSupported, useKeyboardLock } from '../hooks/useKeyboardLock.js';
import {
  REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT,
  recordRemoteDesktopBrowserDiagnostic,
  type RemoteDesktopBrowserDiagnosticEvent,
} from '../remote-desktop-browser-diagnostics.js';
import { FloatingPanel } from './FloatingPanel.js';
import { liveControlFleetRegistry } from '../lib/live-control/fleet-registry.js';
import { liveControlSessionHub } from '../lib/live-control/session-hub.js';
import { DesktopWindowMaximizeButton } from './DesktopWindowMaximizeButton.js';
import { RemoteDesktopMenuBarRestoreButton } from './RemoteDesktopMenuBarControls.js';
import { FileBrowser } from './FileBrowser.js';
import {
  MobileComputerKeyboard,
  modifierFlagsForKeys,
  releaseHeldMobileModifiers,
  type HeldMobileModifier,
  type MobileKeyboardTab,
} from './MobileComputerKeyboard.js';
import { RemoteDesktopVirtualMouseBar } from './RemoteDesktopVirtualMouseBar.js';
import {
  REMOTE_DESKTOP_MACOS_SPACE_SWITCHER_PLACEMENT,
  RemoteDesktopMacSpaceSwitcher,
} from './RemoteDesktopMacSpaceSwitcher.js';
import {
  EMPTY_QUICK_DATA,
  QuickInputPanel,
  type UseQuickDataResult,
} from './QuickInputPanel.js';
import { remoteDesktopDisplayName } from '../remote-desktop-display-name.js';
import type { PreferredDisplayRequest } from '../remote-desktop-workspace-state.js';
import { isAikvmOnlyMachine, resolveAikvmCapabilities } from '../remote-desktop-profile.js';
import { KvmAtxPopover, KvmMsdDrawer, useKvmDeviceControls } from './KvmDeviceControls.js';
import { KvmRemoteDesktopView } from './KvmRemoteDesktopView.js';
import {
  loadKvmTargetOsPreference,
  saveKvmTargetOsPreference,
  type KvmTargetOsPreference,
} from '../kvm-remote-desktop-client.js';
import {
  INITIAL_REMOTE_DESKTOP_VIEWPORT,
  clampRemoteDesktopViewport,
  panRemoteDesktopViewportAtEdge,
  remoteDesktopMouseModeViewport,
  REMOTE_DESKTOP_MAX_ZOOM,
  REMOTE_DESKTOP_MIN_ZOOM,
  REMOTE_DESKTOP_POINTER_EDGE_STICKY_RATIO,
  REMOTE_DESKTOP_POINTER_EDGE_STICKY_RATIO_PRECISE,
  stickRemoteDesktopPointerToEdges,
  viewportFromRemoteDesktopPinch,
  type RemoteDesktopViewportGeometry,
  type RemoteDesktopViewport,
} from '../remote-desktop-viewport.js';
import {
  loadRemoteDesktopZoomPreference,
  saveRemoteDesktopZoomPreference,
} from '../remote-desktop-zoom-preference.js';
import {
  REMOTE_DESKTOP_QUALITY_BITRATE_OPTIONS,
  loadRemoteDesktopQualityChoice,
  resolveRemoteDesktopQualityPreference,
  saveRemoteDesktopQualityChoice,
  type RemoteDesktopQualityChoice,
} from '../remote-desktop-quality-preference.js';
import * as VoiceInput from './VoiceInput.js';
import { triggerHapticFeedback } from './VoiceInput.js';
import { VoiceOverlay } from './VoiceOverlay.js';

/** Menu order of the quality modes. */
const QUALITY_MODES: readonly RemoteDesktopQualityMode[] = [
  REMOTE_DESKTOP_QUALITY_MODE.SMOOTH,
  REMOTE_DESKTOP_QUALITY_MODE.BALANCED,
  REMOTE_DESKTOP_QUALITY_MODE.SHARP,
  REMOTE_DESKTOP_QUALITY_MODE.ULTRA,
  REMOTE_DESKTOP_QUALITY_MODE.UNLIMITED,
  REMOTE_DESKTOP_QUALITY_MODE.SAVER,
  REMOTE_DESKTOP_QUALITY_MODE.CUSTOM,
];
const QUALITY_PRIORITIES = Object.values(REMOTE_DESKTOP_QUALITY_PRIORITY);

type ViewScale = 'fit' | 'actual';
type MobileInputMode = 'touch' | 'mouse';
type ClipboardStatus = 'idle' | 'copying' | 'copied' | 'pasting' | 'pasted' | 'synced' | 'empty' | 'failed';
const CLIPBOARD_SYNC_STORAGE_KEY = 'imcodes.web.remote-desktop.clipboard_sync.v1';
const CLIPBOARD_PASTE_ECHO_WINDOW_MS = 3_000;

function loadRemoteDesktopClipboardSync(): boolean {
  try {
    const stored = typeof localStorage !== 'undefined'
      ? localStorage.getItem(CLIPBOARD_SYNC_STORAGE_KEY)
      : null;
    return stored !== '0' && stored !== 'false';
  } catch {
    return true;
  }
}

function saveRemoteDesktopClipboardSync(enabled: boolean): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(CLIPBOARD_SYNC_STORAGE_KEY, enabled ? '1' : '0');
    }
  } catch {
    // Ignore storage failures (private mode / quota).
  }
}

const AUDIO_VOLUME_STORAGE_KEY = 'imcodes.web.remote-desktop.audio_volume.v1';

function loadRemoteDesktopAudioVolume(): number {
  try {
    const stored = typeof localStorage !== 'undefined'
      ? localStorage.getItem(AUDIO_VOLUME_STORAGE_KEY)
      : null;
    const parsed = stored === null ? Number.NaN : Number(stored);
    return Number.isFinite(parsed) ? Math.min(1, Math.max(0, parsed)) : 1;
  } catch {
    return 1;
  }
}

function saveRemoteDesktopAudioVolume(volume: number): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(AUDIO_VOLUME_STORAGE_KEY, String(Math.min(1, Math.max(0, volume))));
    }
  } catch {
    // Ignore storage failures (private mode / quota).
  }
}

const AUDIO_ENABLED_STORAGE_KEY_PREFIX = 'imcodes.web.remote-desktop.audio_enabled.v1.';

function loadRemoteDesktopAudioEnabledPreference(hostKey: string): boolean | null {
  if (!hostKey) return null;
  try {
    const stored = typeof localStorage !== 'undefined'
      ? localStorage.getItem(`${AUDIO_ENABLED_STORAGE_KEY_PREFIX}${hostKey}`)
      : null;
    if (stored === '1' || stored === 'true') return true;
    if (stored === '0' || stored === 'false') return false;
    return null;
  } catch {
    return null;
  }
}

function saveRemoteDesktopAudioEnabledPreference(hostKey: string, enabled: boolean): void {
  if (!hostKey) return;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(`${AUDIO_ENABLED_STORAGE_KEY_PREFIX}${hostKey}`, enabled ? '1' : '0');
    }
  } catch {
    // Ignore storage failures (private mode / quota).
  }
}
type DesktopPointerMoveSource =
  | 'window-mouse'
  | 'window-pointer'
  | 'stage-mouse'
  | 'stage-pointer'
  | 'surface-mouse'
  | 'surface-pointer';

const MAX_VIDEO_ERROR_RECOVERIES_PER_GENERATION = 3;
const VIDEO_ERROR_RECOVERY_BACKOFF_MS = 150;

const NOOP_QUICK_DATA: UseQuickDataResult = {
  data: EMPTY_QUICK_DATA,
  loaded: true,
  recordHistory: () => {},
  addCommand: () => {},
  addPhrase: () => {},
  removeCommand: () => {},
  removePhrase: () => {},
  removeHistory: () => {},
  removeSessionHistory: () => {},
  clearHistory: () => {},
  clearSessionHistory: () => {},
};

interface TouchPoint {
  x: number;
  y: number;
}

type TouchSingleGesture = {
  kind: 'single';
  pointerId: number;
  start: TouchPoint;
  startedAt: number;
  moved: boolean;
  longPressFired: boolean;
  longPressTimer: ReturnType<typeof setTimeout> | null;
  viewport: RemoteDesktopViewport;
};

/**
 * A two-finger touch starts ambiguous ('pending') and resolves to exactly
 * one of the other two phases on the first move past a small jitter
 * threshold: fingers moving apart/together (distance changing) means
 * pinch-to-zoom the local view, same as before; fingers moving together
 * (center moving, distance roughly constant) means scroll the remote
 * content instead. Once resolved the gesture stays that way for its whole
 * duration -- re-deciding on every move would flip modes mid-drag.
 */
type TouchTwoFingerGesture = {
  kind: 'two-finger';
  phase: 'pending' | 'pinch' | 'scroll';
  initialCenter: TouchPoint;
  initialDistance: number;
  viewport: RemoteDesktopViewport;
  lastCenter: TouchPoint;
};

type TouchGesture = TouchSingleGesture | TouchTwoFingerGesture;

type VirtualMouseDrag = {
  kind: 'move';
  pointerId: number;
  start: TouchPoint;
  origin: TouchPoint;
} | {
  kind: 'wheel';
  pointerId: number;
  lastY: number;
};

type VirtualMouseButton = 'left' | 'middle' | 'right';
type DesktopPointerButton = VirtualMouseButton | 'back' | 'forward';

/**
 * Touch-mode's draggable cursor ring: press-drag moves the remote cursor
 * relatively (like the mouse-mode handle) and a plain tap-without-drag left
 * clicks where it sits. Holding it arms it (`is-right`): dragging from there
 * holds the left button down for a real remote drag, and lifting without
 * dragging right clicks.
 */
interface TouchRingPress {
  pointerId: number;
  start: TouchPoint;
  /** Where the finger is now; a held ring starts its drag from here. */
  last: TouchPoint;
  moved: boolean;
  longPressFired: boolean;
  /** Held, then moved: the left button is down on the remote. */
  dragging: boolean;
  longPressTimer: ReturnType<typeof setTimeout> | null;
}

interface DesktopPointerPress {
  button: DesktopPointerButton;
  clientPoint: TouchPoint;
  normalized: TouchPoint;
  snappedDoubleClick: boolean;
}

interface DisplayModeMenuState {
  displayId: string;
  x: number;
  y: number;
}

interface DisplayTabLongPress {
  displayId: string;
  pointerId: number;
  start: TouchPoint;
  timer: ReturnType<typeof setTimeout>;
}

const INITIAL_SNAPSHOT: RemoteDesktopSnapshot = {
  state: REMOTE_DESKTOP_STATE.AUTHORIZING,
  mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
  inputEpoch: 0,
  inputEnabled: false,
  displays: [],
  layoutRevision: 1,
  stream: null,
  durationMs: 0,
  reconnectCount: 0,
  capabilityVersion: REMOTE_DESKTOP_CAPABILITY,
};

/**
 * The resolutions to offer for a display: the ones its driver reported, or the
 * common sizes when the node is too old to report any. A node that reports them
 * decides on its own — offering a size its driver lacks is a control that can
 * only ever do nothing.
 */
function displayModeOptions(
  display: RemoteDesktopSnapshot['displays'][number],
): Array<{ width: number; height: number; label?: string }> {
  if (!display.modes?.length) return [...REMOTE_DESKTOP_COMMON_DISPLAY_MODES];
  const labels = new Map<string, string>(REMOTE_DESKTOP_COMMON_DISPLAY_MODES.map((mode) => (
    [`${mode.width}x${mode.height}`, mode.label] as [string, string]
  )));
  return display.modes.map((mode) => ({
    width: mode.width,
    height: mode.height,
    ...(labels.has(`${mode.width}x${mode.height}`)
      ? { label: labels.get(`${mode.width}x${mode.height}`) }
      : {}),
  }));
}

/** Recommend a Windows DPI scale percentage suited to the target display resolution. */
export function recommendRemoteDesktopDpiPercent(width: number, height: number): number {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return 100;
  if (height >= 2880 || width >= 5120) return 250;
  if (height >= 2160 || width >= 3840) return 200;
  if (height >= 1600 || width >= 2560) return 150;
  if (height >= 1440) return 125;
  return 100;
}

/** How long a refused-command notice stays up before it fades on its own. */
const CONTROL_NOTICE_MS = 6_000;
/** How long the clipboard toast stays up before it fades on its own. */
const CLIPBOARD_STATUS_TOAST_MS = 1_800;
const REMOTE_DESKTOP_QUICK_INPUT_Z_INDEX = 10_050;
const TOUCH_LONG_PRESS_MS = 550;
const TOUCH_DOUBLE_TAP_MS = 400;
const DESKTOP_DOUBLE_CLICK_MS = 500;
// CSS pixels on the controller, not remote 4K pixels. A tiny local hand
// movement can otherwise expand beyond Windows' double-click rectangle after
// scaling and turn an intended double-click into two singles.
const DESKTOP_DOUBLE_CLICK_DISTANCE_PX = 8;
const TOUCH_DOUBLE_TAP_DISTANCE_PX = 32;
// The ring is drawn below the actual cursor position, not on top of it -- a
// fingertip dragging the ring would otherwise sit directly on top of
// whatever it is about to click, hiding the one thing the user needs to see
// to aim it. The cursor marker itself stays exactly where clicks land.
const TOUCH_RING_OFFSET_Y_PX = 72;
// How far a two-finger touch has to move, in either the finger-to-finger
// distance or the pair's center, before it commits to pinch vs. scroll --
// below this it is still just jitter from two fingers landing imperfectly
// together.
const TOUCH_TWO_FINGER_CLASSIFY_PX = 8;
// Matches the virtual-mouse wheel handle's own gain (below), so two-finger
// scroll on the video and dragging that handle feel the same.
const TOUCH_TWO_FINGER_SCROLL_GAIN = 8;
const REMOTE_DESKTOP_WHEEL_DELTA_LIMIT = 10_000;
const REMOTE_DESKTOP_WHEEL_DELTA_LINE_PX = 40;
const REMOTE_DESKTOP_WHEEL_DELTA_PAGE_PX = 400;

function clampRemoteDesktopWheelDelta(raw: number, scale: number): number {
  if (!Number.isFinite(raw)) return 0;
  const scaled = raw * scale;
  if (!Number.isFinite(scaled)) {
    return raw < 0 ? -REMOTE_DESKTOP_WHEEL_DELTA_LIMIT : REMOTE_DESKTOP_WHEEL_DELTA_LIMIT;
  }
  return Math.max(-REMOTE_DESKTOP_WHEEL_DELTA_LIMIT, Math.min(REMOTE_DESKTOP_WHEEL_DELTA_LIMIT, scaled));
}

/** Normalize a browser WheelEvent axis delta into pixel-equivalent units so
 * line-mode (1) and page-mode (2) wheels scroll remote screens reliably while
 * pixel-mode (0) trackpad deltas stay exactly 1x and non-finite/overflowing
 * values are safely sanitized within the protocol range. */
export function normalizeRemoteDesktopWheelDelta(delta: number, deltaMode: number): number {
  const scale = deltaMode === 1
    ? REMOTE_DESKTOP_WHEEL_DELTA_LINE_PX
    : deltaMode === 2
      ? REMOTE_DESKTOP_WHEEL_DELTA_PAGE_PX
      : 1;
  return clampRemoteDesktopWheelDelta(delta, scale);
}
const REMOTE_DESKTOP_CONNECTION_STEPS = [
  'authorize',
  'worker',
  'negotiate',
  'media',
] as const;

function activeRemoteDesktopConnectionStep(
  snapshot: RemoteDesktopSnapshot,
  mediaPresented: boolean,
): number {
  if (snapshot.stream && mediaPresented) return REMOTE_DESKTOP_CONNECTION_STEPS.length;
  switch (snapshot.state) {
    case REMOTE_DESKTOP_STATE.PREPARING:
      return 1;
    case REMOTE_DESKTOP_STATE.CONNECTING:
      return 2;
    case REMOTE_DESKTOP_STATE.DIRECT:
    case REMOTE_DESKTOP_STATE.RELAYED:
    case REMOTE_DESKTOP_STATE.SWITCHING_DISPLAY:
      return 3;
    case REMOTE_DESKTOP_STATE.RECONNECTING:
    case REMOTE_DESKTOP_STATE.STOPPING:
    case REMOTE_DESKTOP_STATE.STOPPED:
    case REMOTE_DESKTOP_STATE.FAILED:
      return -1;
    case REMOTE_DESKTOP_STATE.AUTHORIZING:
    default:
      return 0;
  }
}

export function remoteDesktopQuickInputHistoryKey(hostKey: string): string {
  return `remote-desktop:${hostKey}`;
}

export function resolveRemoteDesktopBrowserOpenUrl(machineId?: string): string | null {
  const candidates: string[] = [];
  if (isNative()) {
    try { candidates.push(getApiBaseUrl()); } catch { /* ignore */ }
  } else {
    if (typeof window !== 'undefined' && window.location?.href) {
      candidates.push(window.location.href);
    }
    try { candidates.push(getApiBaseUrl()); } catch { /* ignore */ }
  }
  for (const candidate of candidates) {
    if (!candidate?.trim()) continue;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        const targetServerId = isPlausibleServerId(machineId) ? machineId : undefined;
        return buildRemoteDesktopAppUrl(targetServerId, parsed.origin);
      }
    } catch {
      // Ignore malformed/non-http(s) URLs.
    }
  }
  return null;
}

export interface RemoteDesktopPanelProps {
  machine: MachineListItem;
  connectionManager?: RemoteDesktopConnectionManager;
  ws?: WsClient | null;
  standalone?: boolean;
  allowStandaloneWindow?: boolean;
  /** Render inside the single remote-desktop workspace root, without another floating shell. */
  embedded?: boolean;
  /** Presentation visibility inside the workspace. The connection remains mounted while hidden. */
  active?: boolean;
  /** Whether the surface is actually painted onscreen (false when minimized or tab inactive). */
  visible?: boolean;
  /** Only the active ordinary host tab may own keyboard/pointer input. */
  inputActive?: boolean;
  /** One-shot request to switch to a preferred display ID once it becomes available. */
  preferredDisplayRequest?: PreferredDisplayRequest;
  onClose(): void;
  /** Clear protected workspace metadata when Server authority is terminally lost. */
  onAuthorityLost?(): void;
  /**
   * Managed desktop-stack z-index. Without it the panel sat at a hardcoded
   * 10020, above every stack-managed window, so no other window could ever be
   * raised over it however the user clicked.
   */
  zIndex?: number;
  /** Raise this window. Wired to a mousedown anywhere inside the panel. */
  onFocus?(): void;
  /** Account-scoped quick-input state shared with chat and every desktop host. */
  quickData?: UseQuickDataResult;
  /** Notify parent workspace when this panel's mobile/virtual keyboard is open. */
  onMobileKeyboardOpenChange?: (open: boolean) => void;
  /** Controlled top menu bar hidden state (used by RemoteDesktopWorkspace). */
  menuBarHidden?: boolean;
  /** Restore callback when menuBarHidden is controlled by a parent container. */
  onShowMenuBar?: () => void;
  /** Optional workspace-level capture controller for atomic multi-tab handoffs. */
  captureController?: RemoteDesktopCaptureController | null;
}

interface RemoteDesktopTransferRow {
  id: string;
  name: string;
  direction: 'send' | 'fetch';
  sourcePath: string;
  destinationPath: string;
  progress: number;
  transport: FileUploadTransportMode | FileDownloadTransportMode;
  status: 'transferring' | 'done' | 'canceled' | 'error';
  /** Known for a file being sent; a fetch learns it only on completion. */
  sizeBytes?: number;
  /** Smoothed, so the number is readable rather than twitching every tick. */
  bytesPerSecond?: number;
  sampledAt?: number;
  sampledBytes?: number;
}

/** Aggregate ring value for the minimized badge: 0 when nothing is running. */
function activeTransferProgress(rows: readonly RemoteDesktopTransferRow[]): {
  active: number;
  progress: number;
} {
  const running = rows.filter((row) => row.status === 'transferring');
  if (running.length === 0) return { active: 0, progress: 0 };
  const total = running.reduce((sum, row) => sum + row.progress, 0);
  return { active: running.length, progress: Math.round(total / running.length) };
}

function WebRtcRemoteDesktopPanel({
  machine,
  connectionManager,
  ws = null,
  standalone = false,
  allowStandaloneWindow = false,
  embedded = false,
  active = true,
  visible,
  inputActive = true,
  preferredDisplayRequest,
  onClose,
  onAuthorityLost,
  zIndex,
  onFocus,
  quickData,
  onMobileKeyboardOpenChange,
  menuBarHidden,
  onShowMenuBar,
  captureController = null,
}: RemoteDesktopPanelProps) {
  const isSurfaceVisible = visible ?? active;
  recordPerfRender('RemoteDesktopPanel');
  const { t } = useTranslation();
  const [snapshot, setSnapshot] = useState<RemoteDesktopSnapshot>(INITIAL_SNAPSHOT);
  const sessionProfile = useMemo(
    () => resolveRemoteDesktopSessionProfile(machine.capabilities),
    [machine.capabilities],
  );
  const aikvmCaps = useMemo(
    () => resolveAikvmCapabilities(machine.capabilities),
    [machine.capabilities],
  );
  const isKvmCapture = sessionProfile?.capture === 'kvm' || aikvmCaps.aikvm;
  const hasAutoUnlockCapability = Boolean(
    machine.capabilities?.includes(CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY),
  );
  const [kvmTargetOsPref, setKvmTargetOsPref] = useState<KvmTargetOsPreference>(
    () => loadKvmTargetOsPreference(machine.serverId),
  );
  const [kvmTargetOsPromptDismissed, setKvmTargetOsPromptDismissed] = useState(false);
  useEffect(() => {
    setKvmTargetOsPref(loadKvmTargetOsPreference(machine.serverId));
    setKvmTargetOsPromptDismissed(false);
  }, [machine.serverId]);
  const kvmSessionConnected = snapshot.state === REMOTE_DESKTOP_STATE.DIRECT
    || snapshot.state === REMOTE_DESKTOP_STATE.RELAYED;
  // ATX/MSD talk over the box HTTP control channel and must remain usable when
  // the target host is powered off or WebRTC video is reconnecting/disconnected.
  const kvmDeviceControlsOperable = Boolean(isSurfaceVisible && inputActive);
  const [kvmToastText, setKvmToastText] = useState<string | null>(null);
  useEffect(() => {
    if (!kvmToastText) return;
    const timer = setTimeout(() => setKvmToastText(null), 2_200);
    return () => clearTimeout(timer);
  }, [kvmToastText]);
  const kvmControls = useKvmDeviceControls({
    serverId: machine.serverId,
    accountUserId: machine.accountUserId,
    ws,
    msdAllowedByDevice: aikvmCaps.aikvm && aikvmCaps.msd,
    atxAllowedByDevice: aikvmCaps.aikvm && aikvmCaps.atx,
    surfaceOperable: kvmDeviceControlsOperable,
    connected: true,
    connectionGeneration: snapshot.reconnectCount ?? 0,
    sendMsdAction: (params) => kvmMsdRequest(machine.serverId, params),
    sendAtxAction: (action) => kvmAtxRequest(machine.serverId, action),
    onToast: setKvmToastText,
  });
  // Computed once, lazily, rather than on every render: what this machine's
  // display scale was left at last time, if anything was ever saved for it.
  const [storedZoomPreference] = useState(() => loadRemoteDesktopZoomPreference(machine.serverId));
  // Fit by default: the whole remote screen scaled to the visible window is
  // what makes a session usable at a glance, especially on a phone where
  // "actual size" at native desktop pixels shows only a small cropped
  // fraction of the screen. "Actual size" stays one toolbar tap away. A
  // remembered preference for this machine overrides the default so a
  // session doesn't reset to it every time.
  const [rawViewScale, setRawViewScale] = useState<ViewScale>(() => storedZoomPreference?.viewScale ?? 'fit');
  const [mobileInputMode, setMobileInputMode] = useState<MobileInputMode>('touch');
  const [viewport, setViewport] = useState<RemoteDesktopViewport>(() => (
    storedZoomPreference
      ? {
        ...INITIAL_REMOTE_DESKTOP_VIEWPORT,
        scale: Math.max(
          REMOTE_DESKTOP_MIN_ZOOM,
          Math.min(REMOTE_DESKTOP_MAX_ZOOM, storedZoomPreference.scale),
        ),
      }
      : INITIAL_REMOTE_DESKTOP_VIEWPORT
  ));
  const [virtualMouse, setVirtualMouse] = useState<TouchPoint>({ x: 0, y: 0 });
  // Brief visual confirmation that a long-press on the touch-mode ring just
  // fired a right-click -- cleared a moment later by touchRingArmedTimerRef,
  // not by the next gesture, so it reads as a flash rather than a mode a user
  // has to remember to back out of.
  const [touchRingArmed, setTouchRingArmed] = useState(false);
  const [viewportGeometryRevision, setViewportGeometryRevision] = useState(0);
  /**
   * How many hover/drag moves this panel actually received from the browser,
   * next to how many the client managed to send. Reported side by side because
   * "the cursor does not follow" has two unrelated causes -- the move never
   * reaching this handler, or reaching it and never leaving -- and the two are
   * indistinguishable from the outside. Sampled, not rendered per event.
   */
  const [pointerMovesSeen, setPointerMovesSeen] = useState(0);
  const pointerMovesSeenRef = useRef(0);
  const pointerMovesUnmappedRef = useRef(0);
  const pointerMovesIngressRef = useRef(0);
  const pointerMovesOutsideRef = useRef(0);
  const pointerMoveIngressBySourceRef = useRef<Record<DesktopPointerMoveSource, number>>({
    'window-mouse': 0,
    'window-pointer': 0,
    'stage-mouse': 0,
    'stage-pointer': 0,
    'surface-mouse': 0,
    'surface-pointer': 0,
  });
  const lastDesktopPointerMoveRef = useRef<{ x: number; y: number; at: number } | null>(null);
  const [pointerMovesUnmapped, setPointerMovesUnmapped] = useState(0);
  const [pointerMovesIngress, setPointerMovesIngress] = useState(0);
  const [pointerMovesOutside, setPointerMovesOutside] = useState(0);
  const [pointerMoveIngressBySource, setPointerMoveIngressBySource] = useState(() => ({
    ...pointerMoveIngressBySourceRef.current,
  }));
  const [transfers, setTransfers] = useState<RemoteDesktopTransferRow[]>([]);
  const [transferError, setTransferError] = useState<string | null>(null);
  const [filePanelOpen, setFilePanelOpen] = useState(false);
  const [fileDrawerMinimized, setFileDrawerMinimized] = useState(false);
  const [mobileQueueOpen, setMobileQueueOpen] = useState(false);
  const [destinationDirectory, setDestinationDirectory] = useState('');
  const [selectedLocalFiles, setSelectedLocalFiles] = useState<File[]>([]);
  const [selectedRemoteFile, setSelectedRemoteFile] = useState('');
  const [legacyFetchPath, setLegacyFetchPath] = useState('');
  const [fileDropActive, setFileDropActive] = useState(false);
  const [mobileTextOpen, setMobileTextOpen] = useState(false);
  const [mobileToolbarExpanded, setMobileToolbarExpanded] = useState(false);
  const [localMenuBarHidden, setLocalMenuBarHidden] = useState(false);
  const effectiveMenuBarHidden = menuBarHidden ?? localMenuBarHidden;
  const [mobileKeyboardTab, setMobileKeyboardTab] = useState<MobileKeyboardTab>('keys');
  const [computerKeyboardCapitals, setComputerKeyboardCapitals] = useState(false);
  const [remoteVoiceOpen, setRemoteVoiceOpen] = useState(false);
  const [heldModifiers, setHeldModifiers] = useState<readonly HeldMobileModifier[]>([]);
  const heldModifiersRef = useRef<readonly HeldMobileModifier[]>(heldModifiers);
  heldModifiersRef.current = heldModifiers;
  // How far the OS on-screen keyboard currently eats into the layout
  // viewport from the bottom. The docked keyboard panel normally just sits
  // in its own grid row, but a phone's own keyboard resizes only the visual
  // viewport (not the layout viewport this panel is sized against), so the
  // browser instead scrolls the focused textarea into view -- carrying the
  // panel's own tab switcher, which sits above that textarea, off the top
  // of the screen along with it. Tracking the inset lets the panel pin
  // itself directly above the OS keyboard instead of riding along with that
  // scroll.
  const [mobileKeyboardViewportInset, setMobileKeyboardViewportInset] = useState(0);
  // The fitted picture's box when the keyboard opened. Opening the keyboard
  // shortens the stage; re-fitting into it rescaled the remote screen under
  // the person's finger. While it is open the picture keeps this size.
  const [keyboardFitSize, setKeyboardFitSize] = useState<{ width: number; height: number } | null>(null);
  // Pinning the panel (above) takes it out of the grid flow entirely --
  // `position: fixed` items are not grid items at all -- so without this the
  // stage's grid row (minmax(0, 1fr)) would expand to reclaim the vacated
  // row and grow well past where the video actually still fits above the OS
  // keyboard, leaving a tall black gap with the video squeezed to the
  // bottom of it. A same-height spacer left behind in the panel's normal
  // grid slot keeps that row's space reserved while the real, pinned panel
  // renders on top of the keyboard.
  const [quickInputOpen, setQuickInputOpen] = useState(false);
  const [quickInputPortalContainer, setQuickInputPortalContainer] = useState<Element | null>(null);
  const [displayModeMenu, setDisplayModeMenu] = useState<DisplayModeMenuState | null>(null);
  const [autoDpiByDisplayId, setAutoDpiByDisplayId] = useState<Record<string, boolean>>({});
  const [clipboardStatus, setClipboardStatus] = useState<ClipboardStatus>('idle');
  const hostKey = remoteDesktopHostKey(machine);
  const hostKeyRef = useRef(hostKey);
  hostKeyRef.current = hostKey;
  const [clipboardSyncEnabled, setClipboardSyncEnabled] = useState<boolean>(() => loadRemoteDesktopClipboardSync());
  const [storedAudio, setStoredAudio] = useState<{
    hostKey: string;
    enabled: boolean;
    shouldSync: boolean;
  }>(() => {
    const saved = loadRemoteDesktopAudioEnabledPreference(hostKey);
    return { hostKey, enabled: saved ?? false, shouldSync: saved !== null };
  });
  const currentAudio = storedAudio.hostKey === hostKey
    ? storedAudio
    : (() => {
      const saved = loadRemoteDesktopAudioEnabledPreference(hostKey);
      return { hostKey, enabled: saved ?? false, shouldSync: saved !== null };
    })();
  const audioEnabled = currentAudio.enabled;
  const audioShouldSync = currentAudio.shouldSync;
  const [audioVolume, setAudioVolume] = useState<number>(() => loadRemoteDesktopAudioVolume());
  const [audioBlocked, setAudioBlocked] = useState(false);
  const lastHandledRemoteClipboardRef = useRef<{
    hostKey: string;
    serverId: string;
    generation: number;
    id: number;
  }>({ hostKey: '', serverId: '', generation: -1, id: 0 });
  const lastLocalPastedRef = useRef<{ text: string; at: number } | null>(null);
  const clipboardWriteEpochRef = useRef(0);
  const latestClipboardWriteAttemptRef = useRef(0);
  const pendingRemoteClipboardWriteRef = useRef<{ epoch: number; text: string } | null>(null);
  const pasteButtonRef = useRef<HTMLButtonElement | null>(null);
  const [mediaPresented, setMediaPresented] = useState(false);
  const [mediaRecovering, setMediaRecovering] = useState(false);
  const [hasCachedFrame, setHasCachedFrame] = useState(false);
  const [videoSurfaceKey, setVideoSurfaceKey] = useState(0);
  const [desktopMaximized, setDesktopMaximized] = useState(false);
  const [nerdStatsOpen, setNerdStatsOpen] = useState(false);
  const [controlNotice, setControlNotice] = useState<{ id: number; text: string } | null>(null);
  const clientRef = useRef<RemoteDesktopManagedConnection | null>(null);
  const ownedConnectionManagerRef = useRef<RemoteDesktopConnectionManager | null>(null);
  const presentationRef = useRef<object>({});
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const panelHostKey = remoteDesktopHostKey(machine);

  useEffect(() => liveControlFleetRegistry.registerPanelTarget({
    hostKey: panelHostKey,
    serverId: machine.serverId,
    nodeId: machine.nodeId,
    accountUserId: machine.accountUserId ?? null,
    displayName: machine.displayName,
    os: machine.os ?? null,
    online: machine.online !== false,
    canView: true,
    canExecute: machine.execEnabled !== false,
    controlMode: 'hybrid',
    getVideoElement: () => videoRef.current,
    getConnection: () => clientRef.current,
  }), [machine.accountUserId, machine.displayName, machine.execEnabled, machine.nodeId, machine.online, machine.os, machine.serverId, panelHostKey]);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const lastFrameCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [stageFocused, setStageFocused] = useState(false);
  const captureTokenRef = useRef<symbol>(Symbol('remote-desktop-capture'));
  const shouldCaptureRef = useRef(false);
  const windowBlurredRef = useRef(false);
  const mobileTextOpenRef = useRef(false);
  const clipboardSyncEnabledRef = useRef(true);
  const targetPlatformRef = useRef<RemoteDesktopTargetPlatform>(null);
  const fallbackForwardedKeysRef = useRef<Map<string, {
    mappedCode: string;
    mappedKey: string;
    modifiers: { control: boolean; alt: boolean; meta?: boolean };
    neededModCodes: string[];
  }>>(new Map());
  const fallbackSyntheticModifiersRef = useRef<Map<string, FallbackModifierKey>>(new Map());
  const fallbackUsedCommandBridgeRef = useRef(false);
  const hasAutoFocusedReadyRef = useRef(false);
  const onKeyRef = useRef<(event: KeyboardEvent, down: boolean, fromFallback?: boolean) => void>(() => {});
  const onStagePasteRef = useRef<(event: ClipboardEvent) => void>(() => {});
  const releaseFallbackInputRef = useRef<() => void>(() => {});
  const panelRef = useRef<HTMLDivElement | null>(null);
  const hasResizeObserverRef = useRef(false);
  const pointerGeometryCacheRef = useRef<{
    dirty: boolean;
    stageEl: HTMLDivElement | null;
    videoEl: HTMLVideoElement | null;
    stageRect: DOMRect | null;
    videoRect: DOMRect | null;
    metrics: ReturnType<typeof resolveCssZoomMetrics> | null;
    videoWidth: number;
    videoHeight: number;
  }>({
    dirty: true,
    stageEl: null,
    videoEl: null,
    stageRect: null,
    videoRect: null,
    metrics: null,
    videoWidth: 0,
    videoHeight: 0,
  });

  const invalidatePointerGeometryCache = useCallback(() => {
    pointerGeometryCacheRef.current.dirty = true;
  }, []);

  const readPointerGeometry = useCallback((forceFresh = false) => {
    const stage = stageRef.current;
    const video = videoRef.current;
    const cache = pointerGeometryCacheRef.current;
    const videoReady = Boolean(video && video.videoWidth > 0 && video.videoHeight > 0);
    const cacheValid = !forceFresh
      && hasResizeObserverRef.current
      && !cache.dirty
      && Boolean(stage)
      && cache.stageEl === stage
      && cache.stageRect !== null
      && cache.stageRect.width > 0
      && cache.stageRect.height > 0
      && cache.metrics !== null
      && (
        !videoReady
        || (
          cache.videoEl === video
          && cache.videoRect !== null
          && cache.videoRect.width > 0
          && cache.videoRect.height > 0
          && cache.videoWidth === video!.videoWidth
          && cache.videoHeight === video!.videoHeight
        )
      );
    if (cacheValid) {
      return {
        stageRect: cache.stageRect!,
        videoRect: videoReady ? cache.videoRect! : null,
        metrics: cache.metrics!,
      };
    }

    const stageRect = stage ? stage.getBoundingClientRect() : null;
    const videoRect = videoReady && video ? video.getBoundingClientRect() : null;
    const metrics = resolveCssZoomMetrics(document, window, stage);
    cache.stageEl = stage;
    cache.videoEl = video;
    cache.stageRect = stageRect;
    cache.videoRect = videoRect;
    cache.metrics = metrics;
    cache.videoWidth = video?.videoWidth ?? 0;
    cache.videoHeight = video?.videoHeight ?? 0;
    // Never latch 0x0 unlaid-out boxes before initial mount layout or test rect stubs.
    cache.dirty = !hasResizeObserverRef.current
      || !stageRect
      || stageRect.width <= 0
      || stageRect.height <= 0
      || Boolean(videoReady && (!videoRect || videoRect.width <= 0 || videoRect.height <= 0));

    return {
      stageRect,
      videoRect,
      metrics,
    };
  }, []);
  const quickInputTriggerRef = useRef<HTMLDivElement | null>(null);
  const quickInputSentRef = useRef(false);
  const quickInputBindingRef = useRef<{
    hostKey: string;
    inputEpoch: number;
    client: RemoteDesktopManagedConnection;
  } | null>(null);
  // Shared with the workspace chrome, so that Esc, a second fullscreen
  // elsewhere on the page, and a browser that refuses outright all behave the
  // same wherever the button appears.
  const fullscreen = useFullscreen(panelRef);
  // The shortcuts the browser keeps for itself (Command+T, Command+N,
  // Control+W, ...) reach this page only while it holds fullscreen AND the
  // keyboard lock -- see useKeyboardLock for why they are invisible to every
  // key handler otherwise. The panel is sometimes the fullscreen element and
  // sometimes sits inside a fullscreen workspace, so this follows the
  // containing element rather than identity.
  const [insideFullscreen, setInsideFullscreen] = useState(false);
  const [mobileDevice, setMobileDevice] = useState(() => isMobileDevice());
  const viewScale: ViewScale = mobileDevice ? 'fit' : rawViewScale;
  const [toolsTrayOpen, setToolsTrayOpen] = useState(false);
  const toolsTriggerRef = useRef<HTMLButtonElement | null>(null);
  const toolsTrayRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => subscribeDeviceLayoutChange(() => setMobileDevice(isMobileDevice()), { includeResize: false }), []);
  useEffect(() => {
    const syncFullscreen = () => {
      setInsideFullscreen(fullscreenContainerFor(panelRef.current) !== null);
    };
    syncFullscreen();
    document.addEventListener('fullscreenchange', syncFullscreen);
    return () => document.removeEventListener('fullscreenchange', syncFullscreen);
  }, []);
  useKeyboardLock(insideFullscreen && snapshot.inputEnabled);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mobileTextInputRef = useRef<HTMLTextAreaElement | null>(null);
  const desktopExternalImeInputRef = useRef<HTMLTextAreaElement | null>(null);
  const desktopExternalImeComposingRef = useRef(false);
  const desktopExternalImeLastCompositionRef = useRef<{ value: string; at: number } | null>(null);
  const desktopExternalImeActiveRef = useRef(false);
  const previousDesktopExternalImeActiveRef = useRef(false);
  const previousSnapshotStateRef = useRef(snapshot.state);
  const snapshotStateRef = useRef(snapshot.state);
  snapshotStateRef.current = snapshot.state;
  const stageFocusedRef = useRef(false);
  const pendingDesktopFocusRestoreRef = useRef(false);
  const lastDesktopPointerTypeRef = useRef<string>('mouse');
  const DESKTOP_EXTERNAL_IME_DEDUPE_MS = 200;
  const selectedDisplay = snapshot.displays.find((display) => display.id === snapshot.selectedDisplayId);
  const isExternalDisplaySelected = isRemoteDesktopExternalDisplayId(selectedDisplay?.id ?? snapshot.selectedDisplayId);
  const desktopExternalImeActive = snapshot.inputEnabled
    && !mobileTextOpen
    && isExternalDisplaySelected;
  desktopExternalImeActiveRef.current = desktopExternalImeActive;
  // The node can filter and order a directory itself (so a folder with
  // thousands of files sorts by what is really newest, not by the first 512
  // names). Without it the listing is plain and the browser works with it.
  const supportsDirectoryQuery = Boolean(machine.capabilities?.includes(FILE_TRANSFER_DIRECTORY_QUERY_CAPABILITY));
  const machineAccountScope = resolveExplicitTargetAccountScope(
    machine.accountUserId,
    Boolean(machine.accountBadge),
  );
  const machineDirectoryAdapter = useMemo(
    () => new MachineDirectoryWsAdapter(machine.serverId, {
      supportsQuery: supportsDirectoryQuery,
      ...(machineAccountScope ?? {}),
    }),
    // Re-create only when server/query capability or the machine's own accountUserId changes,
    // so toggling global UI scope or signing a companion in/out never tears down an open browser.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [machine.serverId, supportsDirectoryQuery, machine.accountUserId],
  );
  const displayModeMenuRef = useRef<HTMLDivElement | null>(null);
  // Seeded from viewport's own (possibly restored) initial value, not the
  // bare default -- they must never start out of sync with each other.
  const viewportRef = useRef<RemoteDesktopViewport>(viewport);
  // The mode/display viewport-reset effect below must not discard a scale
  // just restored from this machine's saved preference on its very first
  // (mount-time) run -- only real, later display/mode changes should reset
  // it back to the plain default.
  const hasResetViewportOnMountRef = useRef(false);
  /**
   * What a viewport reset is actually FOR: another display, another view mode,
   * another input mode, a new layout. Re-running on geometry alone (this
   * effect also watches the stage's size) threw away a hand-set zoom whenever
   * the stage resized -- opening the phone keyboard, collapsing the toolbar,
   * rotating -- which is exactly what "the keyboard must not change the zoom"
   * is about.
   */
  const viewportResetKeyRef = useRef<string | null>(null);
  // The first usable stage geometry is the virtual mouse's initial mount. A
  // later geometry-only refresh must keep the user's ring position, while a
  // real reset trigger (display/layout/scale/input mode) starts it over at
  // the new stage's centre.
  const hasInitializedVirtualMouseRef = useRef(false);
  const virtualMouseResetPendingRef = useRef(false);
  const virtualMouseRef = useRef<TouchPoint>({ x: 0, y: 0 });
  const previousUsableGeometryRef = useRef<RemoteDesktopViewportGeometry | null>(null);
  const virtualMouseDragRef = useRef<VirtualMouseDrag | null>(null);
  const virtualMouseEdgePointRef = useRef<TouchPoint | null>(null);
  const virtualMouseEdgeFrameRef = useRef<number | null>(null);
  const heldVirtualButtonsRef = useRef(new Map<number, VirtualMouseButton>());
  const desktopPointerPressesRef = useRef(new Map<number, DesktopPointerPress>());
  const lastDesktopClickRef = useRef<{
    at: number;
    button: DesktopPointerButton;
    point: TouchPoint;
    normalized: TouchPoint;
  } | null>(null);
  const touchPointsRef = useRef(new Map<number, TouchPoint>());
  const touchGestureRef = useRef<TouchGesture | null>(null);
  const lastTouchTapRef = useRef<{
    at: number;
    point: TouchPoint;
    normalized: TouchPoint;
  } | null>(null);
  const lastTouchRemotePointRef = useRef<TouchPoint>({ x: 0.5, y: 0.5 });
  const touchRingPressRef = useRef<TouchRingPress | null>(null);
  const touchRingArmedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const transferControllersRef = useRef(new Map<string, AbortController>());
  /**
   * The saved file behind each finished fetch that has one. Only a fetch
   * written through the save picker does; one handed to the browser's download
   * manager is invisible to the page and gets no "Show in folder" button.
   */
  const savedFetchFilesRef = useRef(new Map<string, SavedDownloadFileHandle>());
  const displayTabLongPressRef = useRef<DisplayTabLongPress | null>(null);
  const suppressDisplayTabClickRef = useRef(false);
  const suppressDisplayTabClickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previousInputEnabledRef = useRef(false);
  const inputEnabledRef = useRef(snapshot.inputEnabled);
  inputEnabledRef.current = snapshot.inputEnabled;
  const mediaPresentedRef = useRef(false);
  const mediaStreamGenerationRef = useRef<number | null>(null);
  const mediaRecoveringRef = useRef(false);
  const hasCachedFrameRef = useRef(false);
  const lastCachedFrameAtRef = useRef(Number.NEGATIVE_INFINITY);
  const lastVideoDiagnosticAtRef = useRef(Number.NEGATIVE_INFINITY);
  const isSurfaceVisibleRef = useRef(isSurfaceVisible);
  isSurfaceVisibleRef.current = isSurfaceVisible;
  const previousSurfaceVisibleRef = useRef(isSurfaceVisible);
  const snapshotStreamRef = useRef<MediaStream | null>(null);
  snapshotStreamRef.current = snapshot.stream;
  const retriedEndedStreamRef = useRef<MediaStream | null>(null);
  const recoveryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recoveryFrameCallbackRef = useRef<{ video: HTMLVideoElement; id: number } | null>(null);
  const surfaceRemountedForEpisodeRef = useRef(false);
  const videoErrorRecoveryCountRef = useRef(0);
  const videoErrorRecoveryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Whether the chord the operator started with Command actually sent
  // anything. A browser keeps its own shortcuts (Command+T, Command+N,
  // Command+W): outside fullscreen the page is told Command went down and up
  // and never sees the letter in between, so the remote holds a modifier and
  // nothing happens -- indistinguishable, from the operator's chair, from the
  // shortcut being silently dropped. Counting those says so out loud.
  const commandChordKeysRef = useRef(0);
  const swallowedCommandChordsRef = useRef(0);
  const browserShortcutHintShownRef = useRef(false);
  const browserShortcutHintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mobileInputFocusCancelRef = useRef<(() => void) | null>(null);
  const forwardedCommandCodesRef = useRef(new Set<string>());
  const suppressedCommandCodesRef = useRef(new Set<string>());
  const syntheticCommandControlRef = useRef(false);
  const commandMiddleDragPointerRef = useRef<number | null>(null);
  const forwardedCopyShortcutAtRef = useRef(0);
  const forwardedCutShortcutAtRef = useRef(0);
  const forwardedPasteShortcutAtRef = useRef(0);
  const consumedClipboardKeyCodesRef = useRef(new Set<string>());
  const nativePasteKeyCodesRef = useRef(new Set<string>());
  const forwardedRemoteKeyCodesRef = useRef(new Set<string>());
  // Keys whose press was tapped on the remote as a translated shortcut; their
  // release has nothing left to deliver.
  const translatedKeyCodesRef = useRef(new Set<string>());

  const clearVideoErrorRecoveryTimer = useCallback(() => {
    if (videoErrorRecoveryTimerRef.current !== null) {
      clearTimeout(videoErrorRecoveryTimerRef.current);
      videoErrorRecoveryTimerRef.current = null;
    }
  }, []);

  const recordVideoDiagnostic = useCallback((
    type: RemoteDesktopBrowserDiagnosticEvent,
    callbackNowMs?: number,
    metadata?: VideoFrameCallbackMetadata,
    videoErrorCode?: number,
  ) => {
    const video = videoRef.current;
    recordRemoteDesktopBrowserDiagnostic(machine.serverId, {
      type,
      videoReadyState: video?.readyState,
      videoNetworkState: video?.networkState,
      videoCurrentTimeMs: video && Number.isFinite(video.currentTime)
        ? Math.max(0, Math.round(video.currentTime * 1_000))
        : undefined,
      videoWidth: video?.videoWidth,
      videoHeight: video?.videoHeight,
      ...(videoErrorCode === undefined ? {} : { videoErrorCode }),
      callbackNowMs: callbackNowMs === undefined ? undefined : Math.round(callbackNowMs),
      mediaTimeMs: metadata && Number.isFinite(metadata.mediaTime)
        ? Math.max(0, Math.round(metadata.mediaTime * 1_000))
        : undefined,
      presentedFrames: metadata && Number.isFinite(metadata.presentedFrames)
        ? Math.max(0, Math.round(metadata.presentedFrames))
        : undefined,
      documentVisible: document.visibilityState === 'visible',
    });
  }, [machine.serverId]);

  const clearCachedFrame = useCallback(() => {
    clearVideoErrorRecoveryTimer();
    const canvas = lastFrameCanvasRef.current;
    const hadFrame = hasCachedFrameRef.current;
    if (canvas && hadFrame) {
      canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
      // Resetting the backing store releases the pixel buffer immediately;
      // hiding a canvas alone would retain the last remote desktop in memory.
      canvas.width = 1;
      canvas.height = 1;
    }
    hasCachedFrameRef.current = false;
    const wasRecovering = mediaRecoveringRef.current;
    mediaRecoveringRef.current = false;
    lastCachedFrameAtRef.current = Number.NEGATIVE_INFINITY;
    if (hadFrame) setHasCachedFrame(false);
    if (wasRecovering) setMediaRecovering(false);
    if (hadFrame) {
      recordVideoDiagnostic(REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.VIDEO_FALLBACK_CLEARED);
    }
  }, [clearVideoErrorRecoveryTimer, recordVideoDiagnostic]);

  const showCachedFrame = useCallback((
    type: RemoteDesktopBrowserDiagnosticEvent,
    videoErrorCode?: number,
  ) => {
    recordVideoDiagnostic(type, undefined, undefined, videoErrorCode);
    if (!hasCachedFrameRef.current || mediaRecoveringRef.current) return;
    mediaRecoveringRef.current = true;
    setMediaRecovering(true);
    recordVideoDiagnostic(REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.VIDEO_FALLBACK_SHOWN);
  }, [recordVideoDiagnostic]);

  const cachePresentedFrame = useCallback((
    video: HTMLVideoElement,
    callbackNowMs: number,
    metadata: VideoFrameCallbackMetadata,
  ) => {
    if (video.videoWidth <= 0 || video.videoHeight <= 0) return;
    if (!hasCachedFrameRef.current
      || callbackNowMs - lastCachedFrameAtRef.current >= 250) {
      const canvas = lastFrameCanvasRef.current;
      const context = canvas?.getContext('2d');
      if (canvas && context) {
        const scale = Math.min(1, 1_280 / video.videoWidth, 720 / video.videoHeight);
        const width = Math.max(1, Math.round(video.videoWidth * scale));
        const height = Math.max(1, Math.round(video.videoHeight * scale));
        if (canvas.width !== width) canvas.width = width;
        if (canvas.height !== height) canvas.height = height;
        try {
          context.drawImage(video, 0, 0, width, height);
          lastCachedFrameAtRef.current = callbackNowMs;
          if (!hasCachedFrameRef.current) {
            hasCachedFrameRef.current = true;
            setHasCachedFrame(true);
          }
        } catch {
          // A browser may temporarily refuse a draw while the decoder changes
          // surfaces. Keep the already cached frame; never replace it with
          // blank pixels merely because this refresh failed.
        }
      }
    }
    if (callbackNowMs - lastVideoDiagnosticAtRef.current >= 1_000) {
      lastVideoDiagnosticAtRef.current = callbackNowMs;
      recordVideoDiagnostic(
        REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.VIDEO_FRAME,
        callbackNowMs,
        metadata,
      );
    }
    videoErrorRecoveryCountRef.current = 0;
    if (mediaRecoveringRef.current) {
      mediaRecoveringRef.current = false;
      setMediaRecovering(false);
      recordVideoDiagnostic(REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.VIDEO_FALLBACK_HIDDEN);
    }
  }, [recordVideoDiagnostic]);
  const supportsDirectoryTransfer = Boolean(machine.capabilities?.includes(FILE_TRANSFER_DIRECTORY_CAPABILITY));
  const supportsPathHandleTransfer = Boolean(machine.capabilities?.includes(FILE_TRANSFER_PATH_HANDLE_CAPABILITY));
  // Descriptive OS metadata (machine.os) is deliberately not authority here,
  // matching the rest of the remote-desktop stack: this is the same
  // capability-resolved platform the readiness/profile resolver already
  // uses to decide what the session can do, now also used to decide what an
  // Apple controller's Command key means on the wire for THIS target.
  const targetPlatform = useMemo(() => {
    if (!isKvmCapture) {
      return resolveRemoteDesktopSessionProfile(machine.capabilities)?.platform ?? null;
    }
    if (kvmTargetOsPref !== 'auto') return kvmTargetOsPref;
    return snapshot.kvmTargetOs ?? KVM_TARGET_OS.WINDOWS;
  }, [isKvmCapture, kvmTargetOsPref, machine.capabilities, snapshot.kvmTargetOs]);
  const selectKvmTargetOsPreference = (next: KvmTargetOsPreference) => {
    setKvmTargetOsPref(next);
    saveKvmTargetOsPreference(machine.serverId, next);
    if (next !== 'auto') {
      setKvmTargetOsPromptDismissed(true);
    }
    releaseInputState();
  };
  const kvmTargetOsLabel = (os: KvmTargetOs) => t(`kvm.target_os_${os}`);
  const kvmTargetOsAutoLabel = snapshot.kvmTargetOs
    ? t('kvm.target_os_auto_detected', { os: kvmTargetOsLabel(snapshot.kvmTargetOs) })
    : t('kvm.target_os_auto');
  const showKvmTargetOsPrompt = Boolean(
    isKvmCapture
    && kvmSessionConnected
    && !snapshot.kvmTargetOs
    && kvmTargetOsPref === 'auto'
    && !kvmTargetOsPromptDismissed,
  );
  const commandBridge = useMemo(
    () => remoteDesktopCommandBridge(readControllerPlatform(), targetPlatform),
    [targetPlatform],
  );
  const fetchSourcePath = supportsPathHandleTransfer
    ? (supportsDirectoryTransfer ? selectedRemoteFile : legacyFetchPath.trim())
    : '';
  const handleRemotePathChange = useCallback((path: string) => {
    // A sentinel is a REQUEST, not a location. The browser publishes it the
    // instant navigation starts and only rewrites it to the daemon's
    // `resolvedPath` once the listing lands, so accepting it here would briefly
    // advertise ":downloads:" as the send destination -- and a send in that
    // window would target a directory that does not exist.
    const isUnresolved = path === FILE_TRANSFER_DIRECTORY_PATH.WINDOWS_DRIVES
      || path === FILE_TRANSFER_DIRECTORY_PATH.WINDOWS_DRIVES_ROOT
      || isFileTransferWellKnownDirectoryPath(path)
      || path === t('file_browser.this_pc');
    setDestinationDirectory(isUnresolved ? '' : path);
    setSelectedRemoteFile('');
  }, [t]);
  const handleRemoteSelectionChange = useCallback((path: string | null, isDirectory: boolean) => {
    if (!path) {
      setSelectedRemoteFile('');
      return;
    }
    if (isDirectory) {
      setDestinationDirectory(path);
      setSelectedRemoteFile('');
      return;
    }
    setSelectedRemoteFile(path);
  }, []);
  if (!connectionManager && !ownedConnectionManagerRef.current) {
    ownedConnectionManagerRef.current = new RemoteDesktopConnectionManager();
  }
  const manager = connectionManager ?? ownedConnectionManagerRef.current!;
  const resolvedQuickData = quickData ?? NOOP_QUICK_DATA;
  const quickInputContextRef = useRef({ active, inputActive, hostKey });
  // Event handlers retained by a just-detached portal must consult the latest
  // presentation, not the render in which the picker opened.
  quickInputContextRef.current = { active, inputActive, hostKey };

  useEffect(() => () => machineDirectoryAdapter.destroy(), [machineDirectoryAdapter]);

  // This viewer's stream quality for this machine. Per viewer: every viewer
  // has their own encoder on the node, so one person's choice never changes
  // what anyone else watching the same desktop receives.
  // Remembered per server in this browser. Keyed by the server it was loaded
  // for, so a panel re-pointed at another server (same component, new
  // machine prop) picks up THAT server's choice instead of carrying this one.
  const [storedQuality, setStoredQuality] = useState<{ serverId: string; choice: RemoteDesktopQualityChoice }>(
    () => ({ serverId: machine.serverId, choice: loadRemoteDesktopQualityChoice(machine.serverId) }),
  );
  const qualityChoice = storedQuality.serverId === machine.serverId
    ? storedQuality.choice
    : loadRemoteDesktopQualityChoice(machine.serverId);
  useEffect(() => {
    if (storedQuality.serverId !== machine.serverId) {
      setStoredQuality({ serverId: machine.serverId, choice: loadRemoteDesktopQualityChoice(machine.serverId) });
    }
  }, [machine.serverId, storedQuality.serverId]);
  const [qualityCustomOpen, setQualityCustomOpen] = useState(false);
  const qualityCustomRef = useRef<HTMLDivElement | null>(null);
  const qualityTriggerRef = useRef<HTMLButtonElement | null>(null);
  const qualityPopoverRef = useRef<HTMLDivElement | null>(null);
  const [qualityPopoverPosition, setQualityPopoverPosition] = useState<{
    left: number;
    top?: number;
    bottom?: number;
  } | null>(null);
  const updateQualityChoice = useCallback((next: RemoteDesktopQualityChoice) => {
    setStoredQuality({ serverId: machine.serverId, choice: next });
    saveRemoteDesktopQualityChoice(machine.serverId, next);
  }, [machine.serverId]);
  const updateCustomQuality = useCallback((patch: Partial<RemoteDesktopQualityPreference>) => {
    updateQualityChoice({
      mode: REMOTE_DESKTOP_QUALITY_MODE.CUSTOM,
      custom: { ...qualityChoice.custom, ...patch },
    });
  }, [qualityChoice.custom, updateQualityChoice]);
  const relayCapBps = snapshot.route === REMOTE_DESKTOP_ROUTE.RELAY ? snapshot.relayBitrateCapBps : undefined;
  const relayCapped = !!relayCapBps;
  const wantsDirectUncapped = qualityChoice.mode === REMOTE_DESKTOP_QUALITY_MODE.UNLIMITED
    || (qualityChoice.mode === REMOTE_DESKTOP_QUALITY_MODE.CUSTOM
      && qualityChoice.custom.maxBitrateBps === 0);
  const nonDirectUncappedNotice = wantsDirectUncapped
    && snapshot.route !== REMOTE_DESKTOP_ROUTE.DIRECT
    && !relayCapped;
  const relayCapText = relayCapBps
    ? t('remote_desktop.quality_relay_cap', {
      mbps: (relayCapBps / 1_000_000).toFixed(relayCapBps < 1_000_000 ? 1 : 0),
    })
    : '';
  useEffect(() => {
    if (!qualityCustomOpen) return;
    // The toolbar groups clip their contents, so the popover lives in a portal
    // pinned to the ⚙ segment; above it when the toolbar sits near the bottom.
    const place = () => {
      const triggerEl = qualityTriggerRef.current;
      const rect = triggerEl?.getBoundingClientRect();
      if (!rect) return;
      const metrics = resolveCssZoomMetrics(document, window, triggerEl);
      const rectCss = domRectToCssLayoutRect(rect, metrics);
      const viewportCss = cssLayoutViewportSize(metrics, window);
      const width = 260;
      const left = Math.max(8, Math.min(rectCss.right - width, viewportCss.width - width - 8));
      setQualityPopoverPosition(rectCss.bottom + 300 < viewportCss.height
        ? { left, top: rectCss.bottom + 6 }
        : { left, bottom: viewportCss.height - rectCss.top + 6 });
    };
    place();
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (qualityCustomRef.current?.contains(target) || qualityPopoverRef.current?.contains(target)) return;
      setQualityCustomOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setQualityCustomOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      setQualityPopoverPosition(null);
    };
  }, [qualityCustomOpen]);

  useEffect(() => {
    const connection = manager.presentation(machine, presentationRef.current);
    clientRef.current = connection;
    const unsubscribe = connection.subscribe(
      presentationRef.current,
      setSnapshot,
      { controlsInput: inputActive },
    );
    void connection.start();
    return () => {
      unsubscribe();
      if (clientRef.current === connection) clientRef.current = null;
    };
  }, [hostKey, inputActive, machine.serverId, manager]);

  // Declared after the connection effect so a fresh connection already sits in
  // clientRef; the client remembers it and re-sends on every worker session.
  useEffect(() => {
    clientRef.current?.setQualityPreference?.(
      resolveRemoteDesktopQualityPreference(qualityChoice),
      // Presets (including Unlimited's direct-distress guard) use the guard; hand-tuned custom caps are respected as is.
      { latencyGuard: qualityChoice.mode !== REMOTE_DESKTOP_QUALITY_MODE.CUSTOM },
    );
  }, [qualityChoice, hostKey, inputActive, machine.serverId, manager]);

  useEffect(() => {
    clientRef.current?.setClipboardSync?.(clipboardSyncEnabled);
  }, [clipboardSyncEnabled, hostKey, inputActive, machine.serverId, manager]);

  const handledPreferredDisplayTokenRef = useRef<number>(0);
  useEffect(() => {
    const req = preferredDisplayRequest;
    if (!req || req.token <= handledPreferredDisplayTokenRef.current) return;
    if (!inputActive) return;
    const client = clientRef.current;
    if (!client) return;
    const target = snapshot.displays.find((display) => display.id === req.displayId && display.available);
    if (!target) return;
    if (snapshot.selectedDisplayId === req.displayId) {
      handledPreferredDisplayTokenRef.current = req.token;
      return;
    }
    const dispatched = client.selectDisplay(req.displayId);
    // Mark handled once dispatched or once control input is already active so a
    // rejected request cannot loop on subsequent topology refreshes; a new explicit
    // click allocates a higher token and retries cleanly.
    if (dispatched || snapshot.inputEnabled) {
      handledPreferredDisplayTokenRef.current = req.token;
    }
  }, [
    preferredDisplayRequest,
    inputActive,
    hostKey,
    machine.serverId,
    manager,
    snapshot.displays,
    snapshot.selectedDisplayId,
    snapshot.inputEnabled,
  ]);

  const attemptAudioPlay = useCallback((
    el: HTMLAudioElement | null,
    options?: { deferPreStreamAbort?: boolean; stream?: MediaStream | null },
  ) => {
    if (!el || typeof el.play !== 'function') return;
    const targetStream = options && 'stream' in options
      ? (options.stream ?? null)
      : ((el.srcObject as MediaStream | null) ?? null);
    if (el.error) {
      el.srcObject = null;
      if (targetStream) {
        el.srcObject = targetStream;
      }
    } else if (targetStream && el.srcObject !== targetStream) {
      el.srcObject = targetStream;
    }
    try {
      void Promise.resolve(el.play()).then(() => {
        setAudioBlocked(false);
      }).catch((err: unknown) => {
        const name = (err && typeof err === 'object' && 'name' in err)
          ? String((err as { name?: unknown }).name)
          : '';
        // When invoked synchronously in the click gesture before srcObject is attached,
        // browsers may reject AbortError/NotSupportedError merely for lack of a media
        // source yet; surface blocked on NotAllowedError or whenever a stream is attached.
        if (!options?.deferPreStreamAbort || Boolean(el.srcObject) || name === 'NotAllowedError') {
          setAudioBlocked(true);
        }
      });
    } catch {
      setAudioBlocked(true);
    }
  }, []);

  useEffect(() => {
    if (storedAudio.hostKey !== hostKey) {
      const saved = loadRemoteDesktopAudioEnabledPreference(hostKey);
      setStoredAudio({ hostKey, enabled: saved ?? false, shouldSync: saved !== null });
      setAudioBlocked(false);
    }
  }, [hostKey, storedAudio.hostKey]);

  useEffect(() => {
    if (!audioShouldSync) return;
    clientRef.current?.setAudioEnabled?.(audioEnabled);
  }, [audioEnabled, audioShouldSync, hostKey, inputActive, machine.serverId, manager]);

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    const nextStream = snapshot.audioStream ?? null;
    const shouldMute = !audioEnabled || remoteVoiceOpen || !isSurfaceVisible;
    if (shouldMute) {
      el.muted = true;
      if (!el.paused) el.pause?.();
      if (el.srcObject !== nextStream) {
        el.srcObject = nextStream;
      }
      el.volume = Math.min(1, Math.max(0, audioVolume));
      if (!nextStream) {
        setAudioBlocked(false);
      }
      return;
    }
    el.volume = Math.min(1, Math.max(0, audioVolume));
    el.muted = false;
    if (nextStream) {
      attemptAudioPlay(el, { stream: nextStream });
    } else {
      if (el.srcObject !== null) {
        el.srcObject = null;
      }
      setAudioBlocked(false);
    }
  }, [attemptAudioPlay, audioEnabled, audioVolume, isSurfaceVisible, remoteVoiceOpen, snapshot.audioStream]);

  useEffect(() => () => {
    const el = audioRef.current;
    if (!el) return;
    el.pause?.();
    if (el.srcObject !== null) el.srcObject = null;
  }, []);

  const invalidatePendingClipboardWrites = useCallback(() => {
    clipboardWriteEpochRef.current += 1;
    latestClipboardWriteAttemptRef.current += 1;
    pendingRemoteClipboardWriteRef.current = null;
  }, []);

  useEffect(() => {
    lastHandledRemoteClipboardRef.current = {
      hostKey,
      serverId: machine.serverId,
      generation: -1,
      id: 0,
    };
    lastLocalPastedRef.current = null;
    invalidatePendingClipboardWrites();
  }, [hostKey, invalidatePendingClipboardWrites, machine.serverId]);

  useEffect(() => {
    invalidatePendingClipboardWrites();
    if (!snapshot.inputEnabled || snapshot.mode !== REMOTE_DESKTOP_ACCESS_MODE.CONTROL) {
      lastLocalPastedRef.current = null;
    }
  }, [
    inputActive,
    invalidatePendingClipboardWrites,
    snapshot.inputEnabled,
    snapshot.inputEpoch,
    snapshot.mode,
  ]);

  const writeRemoteClipboardLocally = useCallback(async (text: string): Promise<boolean> => {
    if (!text) return false;
    const pcAppWriteText = getPcAppBridge()?.clipboard?.writeText;
    const browserWriteText = navigator.clipboard?.writeText;
    const hasPcAppWriter = typeof pcAppWriteText === 'function';
    const hasBrowserWriter = typeof browserWriteText === 'function';
    if (!hasPcAppWriter && !hasBrowserWriter) return false;
    const writeEpoch = clipboardWriteEpochRef.current;
    const attemptId = ++latestClipboardWriteAttemptRef.current;
    const isCurrentAttempt = () => (
      writeEpoch === clipboardWriteEpochRef.current
      && attemptId === latestClipboardWriteAttemptRef.current
    );
    pendingRemoteClipboardWriteRef.current = null;
    try {
      let wrote = false;
      if (hasPcAppWriter) {
        try {
          wrote = Boolean(await pcAppWriteText!(text));
        } catch {
          wrote = false;
        }
        if (!isCurrentAttempt()) {
          return false;
        }
      }
      if (!wrote) {
        if (!hasBrowserWriter) {
          throw new Error('clipboard_write_unavailable');
        }
        await browserWriteText!.call(navigator.clipboard, text);
        if (!isCurrentAttempt()) {
          return false;
        }
      }
      pendingRemoteClipboardWriteRef.current = null;
      setClipboardStatus('synced');
      return true;
    } catch {
      if (isCurrentAttempt()) {
        pendingRemoteClipboardWriteRef.current = { epoch: writeEpoch, text };
      }
      return false;
    }
  }, []);

  const flushPendingRemoteClipboardWrite = useCallback(() => {
    const pending = pendingRemoteClipboardWriteRef.current;
    if (!pending
      || pending.epoch !== clipboardWriteEpochRef.current
      || !clipboardSyncEnabled
      || !snapshot.inputEnabled
      || snapshot.mode !== REMOTE_DESKTOP_ACCESS_MODE.CONTROL) {
      return;
    }
    void writeRemoteClipboardLocally(pending.text);
  }, [clipboardSyncEnabled, snapshot.inputEnabled, snapshot.mode, writeRemoteClipboardLocally]);

  useEffect(() => {
    const update = snapshot.remoteClipboardUpdate;
    if (!update) return;
    const generation = update.connectionGeneration ?? 0;
    const prev = lastHandledRemoteClipboardRef.current;
    const sameStream = prev.hostKey === hostKey
      && prev.serverId === machine.serverId
      && prev.generation === generation;
    if (sameStream && update.id <= prev.id) return;
    lastHandledRemoteClipboardRef.current = {
      hostKey,
      serverId: machine.serverId,
      generation,
      id: update.id,
    };
    if (!clipboardSyncEnabled
      || !snapshot.inputEnabled
      || snapshot.mode !== REMOTE_DESKTOP_ACCESS_MODE.CONTROL
      || (update.inputEpoch !== undefined && update.inputEpoch !== snapshot.inputEpoch)
      || !update.text) {
      return;
    }
    const lastPasted = lastLocalPastedRef.current;
    if (lastPasted
      && lastPasted.text === update.text
      && Date.now() - lastPasted.at < CLIPBOARD_PASTE_ECHO_WINDOW_MS) {
      return;
    }
    void writeRemoteClipboardLocally(update.text);
  }, [
    clipboardSyncEnabled,
    hostKey,
    machine.serverId,
    snapshot.inputEnabled,
    snapshot.inputEpoch,
    snapshot.mode,
    snapshot.remoteClipboardUpdate,
    writeRemoteClipboardLocally,
  ]);

  useEffect(() => {
    if (!clipboardSyncEnabled
      || !snapshot.inputEnabled
      || snapshot.mode !== REMOTE_DESKTOP_ACCESS_MODE.CONTROL) {
      if (!clipboardSyncEnabled) invalidatePendingClipboardWrites();
      return;
    }
    const onFocus = () => {
      flushPendingRemoteClipboardWrite();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [
    clipboardSyncEnabled,
    flushPendingRemoteClipboardWrite,
    invalidatePendingClipboardWrites,
    snapshot.inputEnabled,
    snapshot.mode,
  ]);

  const hasQuickInputAuthority = useCallback((
    connection: RemoteDesktopManagedConnection | null,
    expected?: { hostKey: string; inputEpoch: number; client: RemoteDesktopManagedConnection } | null,
  ): connection is RemoteDesktopManagedConnection => {
    const context = quickInputContextRef.current;
    if (!context.active || !context.inputActive || !connection) return false;
    const current = connection.current();
    if (current.state !== REMOTE_DESKTOP_STATE.DIRECT
      && current.state !== REMOTE_DESKTOP_STATE.RELAYED) return false;
    if (current.mode !== REMOTE_DESKTOP_ACCESS_MODE.CONTROL || !current.inputEnabled) return false;
    return !expected || (
      expected.client === connection
      && expected.hostKey === context.hostKey
      && expected.inputEpoch === current.inputEpoch
    );
  }, []);

  useEffect(() => {
    if (quickInputOpen && !hasQuickInputAuthority(
      clientRef.current,
      quickInputBindingRef.current,
    )) {
      quickInputBindingRef.current = null;
      quickInputSentRef.current = false;
      setQuickInputOpen(false);
    }
  }, [active, hasQuickInputAuthority, hostKey, inputActive, quickInputOpen, snapshot.inputEnabled, snapshot.inputEpoch, snapshot.mode, snapshot.state]);

  useEffect(() => {
    if (!quickInputOpen) return;
    const syncPortalContainer = () => {
      setQuickInputPortalContainer(fullscreenContainerFor(panelRef.current));
    };
    syncPortalContainer();
    document.addEventListener('fullscreenchange', syncPortalContainer);
    return () => document.removeEventListener('fullscreenchange', syncPortalContainer);
  }, [quickInputOpen]);

  useEffect(() => {
    if (isSurfaceVisible && inputActive) return;
    setQualityCustomOpen(false);
    setToolsTrayOpen(false);
    setDisplayModeMenu(null);
    mobileInputFocusCancelRef.current?.();
    mobileInputFocusCancelRef.current = null;
  }, [isSurfaceVisible, inputActive]);

  useEffect(() => {
    quickInputBindingRef.current = null;
    quickInputSentRef.current = false;
    setQuickInputOpen(false);
    mobileInputFocusCancelRef.current?.();
    mobileInputFocusCancelRef.current = null;
  }, [hostKey]);

  useEffect(() => {
    if (!effectiveMenuBarHidden) return;
    setQualityCustomOpen(false);
    setToolsTrayOpen(false);
    quickInputBindingRef.current = null;
    quickInputSentRef.current = false;
    setQuickInputOpen(false);
    setDisplayModeMenu(null);
  }, [effectiveMenuBarHidden]);

  useEffect(() => {
    if (!toolsTrayOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (toolsTriggerRef.current?.contains(target) || toolsTrayRef.current?.contains(target)) return;
      setToolsTrayOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setToolsTrayOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [toolsTrayOpen]);

  useEffect(() => () => {
    if (!connectionManager) manager.stopAll(REMOTE_DESKTOP_STOP_ORIGIN.PANEL_UNMOUNT);
  }, [connectionManager, manager]);

  useEffect(() => {
    const authorityLost = snapshot.terminalReason === REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_REVOKED
      || snapshot.terminalReason === REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_EXPIRED
      || snapshot.error === REMOTE_DESKTOP_ERROR.INVALID_AUTHORITY
      || snapshot.error === REMOTE_DESKTOP_ERROR.AUTHORITY_EXPIRED;
    if (authorityLost) onAuthorityLost?.();
  }, [onAuthorityLost, snapshot.error, snapshot.terminalReason]);

  useEffect(() => () => {
    for (const controller of transferControllersRef.current.values()) controller.abort();
    transferControllersRef.current.clear();
    if (virtualMouseEdgeFrameRef.current !== null) {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(virtualMouseEdgeFrameRef.current);
      } else {
        window.clearTimeout(virtualMouseEdgeFrameRef.current);
      }
      virtualMouseEdgeFrameRef.current = null;
    }
    heldVirtualButtonsRef.current.clear();
    desktopPointerPressesRef.current.clear();
    lastDesktopClickRef.current = null;
    if (touchGestureRef.current?.kind === 'single' && touchGestureRef.current.longPressTimer) {
      clearTimeout(touchGestureRef.current.longPressTimer);
    }
    touchGestureRef.current = null;
    if (touchRingPressRef.current?.longPressTimer) {
      clearTimeout(touchRingPressRef.current.longPressTimer);
    }
    touchRingPressRef.current = null;
    if (touchRingArmedTimerRef.current) {
      clearTimeout(touchRingArmedTimerRef.current);
      touchRingArmedTimerRef.current = null;
    }
    if (displayTabLongPressRef.current) clearTimeout(displayTabLongPressRef.current.timer);
    displayTabLongPressRef.current = null;
    if (suppressDisplayTabClickTimerRef.current) {
      clearTimeout(suppressDisplayTabClickTimerRef.current);
      suppressDisplayTabClickTimerRef.current = null;
    }
    if (browserShortcutHintTimerRef.current) {
      clearTimeout(browserShortcutHintTimerRef.current);
      browserShortcutHintTimerRef.current = null;
    }
    mobileInputFocusCancelRef.current?.();
    mobileInputFocusCancelRef.current = null;
  }, []);

  // A refused layout command is the only outcome the picture cannot show: the
  // desktop keeps streaming unchanged. Surface the node's reason and let it
  // fade, so a second attempt with the same reason still announces itself.
  useEffect(() => {
    const rejection = snapshot.controlRejection;
    if (!rejection || rejection.reason === REMOTE_DESKTOP_CONTROL_REJECTION.QUALITY_UNAVAILABLE) return;
    const text = t(`remote_desktop.control_rejected.${rejection.reason}`);
    setControlNotice((current) => (
      current?.id === rejection.id && current.text === text
        ? current
        : { id: rejection.id, text }
    ));
    const timer = setTimeout(() => {
      setControlNotice((current) => (current?.id === rejection.id ? null : current));
    }, CONTROL_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [snapshot.controlRejection?.id, t]);

  useEffect(() => {
    if (!snapshot.modeError) return;
    const id = Date.now();
    setControlNotice({
      id,
      text: t('remote_desktop.failed', { reason: snapshot.modeError }),
    });
    const timer = setTimeout(() => {
      setControlNotice((current) => (current?.id === id ? null : current));
    }, CONTROL_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [snapshot.modeError, t]);

  // A finished clipboard action (copied/pasted/empty/failed) is a toast, not a
  // permanent toolbar fixture: fade it back to idle on its own so the button
  // group never keeps a stale result around, and never reserves layout space
  // for it while nothing is showing.
  useEffect(() => {
    if (clipboardStatus === 'idle' || clipboardStatus === 'copying' || clipboardStatus === 'pasting') return;
    const timer = setTimeout(() => {
      setClipboardStatus((current) => (
        current === 'idle' || current === 'copying' || current === 'pasting' ? current : 'idle'
      ));
    }, CLIPBOARD_STATUS_TOAST_MS);
    return () => clearTimeout(timer);
  }, [clipboardStatus]);

  useEffect(() => {
    if (!displayModeMenu) return;
    const closeOutside = (event: PointerEvent) => {
      if (!displayModeMenuRef.current?.contains(event.target as Node)) {
        setDisplayModeMenu(null);
      }
    };
    const closeOnKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setDisplayModeMenu(null);
    };
    const closeOnResize = () => setDisplayModeMenu(null);
    document.addEventListener('pointerdown', closeOutside);
    document.addEventListener('keydown', closeOnKey);
    window.addEventListener('resize', closeOnResize);
    return () => {
      document.removeEventListener('pointerdown', closeOutside);
      document.removeEventListener('keydown', closeOnKey);
      window.removeEventListener('resize', closeOnResize);
    };
  }, [displayModeMenu]);

  useEffect(() => {
    const video = videoRef.current;
    return () => {
      if (video && video.srcObject !== null) {
        video.srcObject = null;
      }
    };
  }, [videoSurfaceKey]);

  useEffect(() => {
    // A new peer/media authority must clear sensitive pixels and mount a fresh
    // `<video>` surface so iOS WKWebView does not keep rendering a torn-down
    // decoder layer after reconnect. An in-place quality update may replace the
    // receiver's MediaStream object without changing that authority generation;
    // keep the last frame visible while the same peer's new encoder output arrives.
    const streamGeneration = snapshot.streamGeneration;
    const prevGeneration = mediaStreamGenerationRef.current;
    const generationAdvanced = prevGeneration !== null
      && streamGeneration !== undefined
      && streamGeneration !== prevGeneration;
    const preserveSamePeerFrame = !generationAdvanced
      && snapshot.stream !== null
      && streamGeneration !== undefined
      && mediaPresentedRef.current
      && prevGeneration === streamGeneration;
    mediaStreamGenerationRef.current = streamGeneration ?? null;
    if (snapshot.stream === null) {
      retriedEndedStreamRef.current = null;
      videoErrorRecoveryCountRef.current = 0;
      clearVideoErrorRecoveryTimer();
    }
    if (generationAdvanced) {
      videoErrorRecoveryCountRef.current = 0;
      clearCachedFrame();
      mediaPresentedRef.current = false;
      setMediaPresented(false);
      setVideoSurfaceKey((current) => current + 1);
      return;
    }
    if (preserveSamePeerFrame) {
      showCachedFrame(REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.VIDEO_WAITING);
    } else {
      clearCachedFrame();
      mediaPresentedRef.current = false;
      setMediaPresented(false);
    }
    const video = videoRef.current;
    if (video) {
      if (video.srcObject !== snapshot.stream) {
        video.srcObject = snapshot.stream;
      }
      if (snapshot.stream) {
        void Promise.resolve(video.play?.()).catch(() => {});
      }
    }
    const track = snapshot.stream
      && typeof snapshot.stream.getVideoTracks === 'function'
      ? snapshot.stream.getVideoTracks()[0]
      : undefined;
    if (!track) return;
    const onMute = () => showCachedFrame(REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.VIDEO_WAITING);
    const onEnded = () => clearCachedFrame();
    track.addEventListener('mute', onMute);
    track.addEventListener('ended', onEnded);
    return () => {
      track.removeEventListener('mute', onMute);
      track.removeEventListener('ended', onEnded);
    };
  }, [clearCachedFrame, clearVideoErrorRecoveryTimer, showCachedFrame, snapshot.stream, snapshot.streamGeneration, videoSurfaceKey]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    let handledErrorForSurface = false;
    const hasLiveVideoTrack = (stream: MediaStream | null): boolean => {
      if (!stream) return false;
      const tracks = typeof stream.getVideoTracks === 'function'
        ? stream.getVideoTracks()
        : [];
      return tracks.length > 0
        ? tracks.some((track) => track.readyState !== 'ended')
        : typeof stream.getVideoTracks !== 'function';
    };
    const onWaiting = () => showCachedFrame(REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.VIDEO_WAITING);
    const onStalled = () => showCachedFrame(REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.VIDEO_STALLED);
    const onEmptied = () => snapshot.stream
      ? showCachedFrame(REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.VIDEO_EMPTIED)
      : clearCachedFrame();
    const onPlaying = () => recordVideoDiagnostic(
      REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.VIDEO_PLAYING,
    );
    const onError = () => {
      const errorCode = video.error?.code;
      const stream = snapshot.stream;
      if (stream) {
        showCachedFrame(REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.VIDEO_ERROR, errorCode);
      } else {
        recordVideoDiagnostic(
          REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.VIDEO_ERROR,
          undefined,
          undefined,
          errorCode,
        );
      }
      if (
        handledErrorForSurface
        || !hasLiveVideoTrack(stream)
        || videoErrorRecoveryTimerRef.current !== null
        || videoErrorRecoveryCountRef.current >= MAX_VIDEO_ERROR_RECOVERIES_PER_GENERATION
      ) {
        return;
      }
      handledErrorForSurface = true;
      videoErrorRecoveryCountRef.current += 1;
      const expectedStream = stream;
      const expectedGeneration = mediaStreamGenerationRef.current;
      videoErrorRecoveryTimerRef.current = setTimeout(() => {
        videoErrorRecoveryTimerRef.current = null;
        if (
          snapshotStreamRef.current !== expectedStream
          || mediaStreamGenerationRef.current !== expectedGeneration
          || !hasLiveVideoTrack(expectedStream)
        ) {
          return;
        }
        setVideoSurfaceKey((current) => current + 1);
      }, VIDEO_ERROR_RECOVERY_BACKOFF_MS);
    };
    video.addEventListener('waiting', onWaiting);
    video.addEventListener('stalled', onStalled);
    video.addEventListener('emptied', onEmptied);
    video.addEventListener('playing', onPlaying);
    video.addEventListener('error', onError);
    return () => {
      clearVideoErrorRecoveryTimer();
      video.removeEventListener('waiting', onWaiting);
      video.removeEventListener('stalled', onStalled);
      video.removeEventListener('emptied', onEmptied);
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('error', onError);
    };
  }, [clearCachedFrame, clearVideoErrorRecoveryTimer, recordVideoDiagnostic, showCachedFrame, snapshot.stream, videoSurfaceKey]);

  useEffect(() => {
    if (snapshot.state === REMOTE_DESKTOP_STATE.STOPPING
      || snapshot.state === REMOTE_DESKTOP_STATE.STOPPED
      || snapshot.state === REMOTE_DESKTOP_STATE.FAILED
      || snapshot.terminalReason === REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_REVOKED
      || snapshot.terminalReason === REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_EXPIRED
      || snapshot.error === REMOTE_DESKTOP_ERROR.INVALID_AUTHORITY
      || snapshot.error === REMOTE_DESKTOP_ERROR.AUTHORITY_EXPIRED
      || snapshot.error === REMOTE_DESKTOP_ERROR.ACCESS_DENIED) {
      clearCachedFrame();
    }
  }, [clearCachedFrame, snapshot.error, snapshot.state, snapshot.terminalReason]);

  useEffect(() => () => clearCachedFrame(), [clearCachedFrame]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || typeof video.requestVideoFrameCallback !== 'function') return;
    let disposed = false;
    let callbackId: number | null = null;
    const onPresentedFrame: VideoFrameRequestCallback = (now, metadata) => {
      if (disposed) return;
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        layoutSwitchAwaitingFreshFrameRef.current = false;
        cachePresentedFrame(video, now, metadata);
        if (!mediaPresentedRef.current) {
          mediaPresentedRef.current = true;
          setMediaPresented(true);
        }
        clientRef.current?.noteFirstFramePresented?.(
          video.videoWidth,
          video.videoHeight,
          mediaStreamGenerationRef.current ?? undefined,
        );
        clientRef.current?.acknowledgePresentedFrame(video.videoWidth, video.videoHeight);
      }
      callbackId = video.requestVideoFrameCallback(onPresentedFrame);
    };
    callbackId = video.requestVideoFrameCallback(onPresentedFrame);
    return () => {
      disposed = true;
      if (callbackId !== null) video.cancelVideoFrameCallback?.(callbackId);
    };
  }, [cachePresentedFrame, videoSurfaceKey]);

  const prevLayoutRevisionRef = useRef(0);
  const prevStreamGenForFrameAckRef = useRef<number | null>(null);
  const layoutSwitchAwaitingFreshFrameRef = useRef(false);
  useEffect(() => {
    const streamGen = snapshot.streamGeneration ?? null;
    if (streamGen !== prevStreamGenForFrameAckRef.current) {
      prevStreamGenForFrameAckRef.current = streamGen;
      prevLayoutRevisionRef.current = 0;
      layoutSwitchAwaitingFreshFrameRef.current = false;
    }
    if (snapshot.state === REMOTE_DESKTOP_STATE.SWITCHING_DISPLAY) {
      layoutSwitchAwaitingFreshFrameRef.current = true;
    }
    if (prevLayoutRevisionRef.current > 0 && snapshot.layoutRevision > prevLayoutRevisionRef.current) {
      layoutSwitchAwaitingFreshFrameRef.current = true;
    }
    if (snapshot.layoutRevision > 0) {
      prevLayoutRevisionRef.current = snapshot.layoutRevision;
    }
    if (layoutSwitchAwaitingFreshFrameRef.current || snapshot.inputEnabled || snapshot.layoutRevision <= 0) {
      return;
    }
    const video = videoRef.current;
    if (!video || !video.srcObject || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
      return;
    }
    clientRef.current?.noteFirstFramePresented?.(
      video.videoWidth,
      video.videoHeight,
      mediaStreamGenerationRef.current ?? undefined,
    );
    clientRef.current?.acknowledgePresentedFrame(video.videoWidth, video.videoHeight);
  }, [
    snapshot.layoutRevision,
    snapshot.selectedDisplayId,
    snapshot.inputBlocked,
    snapshot.state,
    snapshot.inputEnabled,
    snapshot.streamGeneration,
    videoSurfaceKey,
  ]);

  // One idempotent browser-side input reset for every lifecycle boundary.
  // Releasing the worker is not enough: virtual combo keys and the synthetic
  // Command→Control bridge live in React refs and otherwise get re-used after
  // a tab/window switch even though the remote ledger was reset.
  const releaseInputState = () => {
    translatedKeyCodesRef.current.clear();
    consumedClipboardKeyCodesRef.current.clear();
    nativePasteKeyCodesRef.current.clear();
    forwardedRemoteKeyCodesRef.current.clear();
    forwardedCommandCodesRef.current.clear();
    suppressedCommandCodesRef.current.clear();
    syntheticCommandControlRef.current = false;
    commandMiddleDragPointerRef.current = null;
    forwardedCopyShortcutAtRef.current = 0;
    forwardedCutShortcutAtRef.current = 0;
    forwardedPasteShortcutAtRef.current = 0;
    heldModifiersRef.current = [];
    setHeldModifiers([]);
    clientRef.current?.releaseAll();
    heldVirtualButtonsRef.current.clear();
    desktopPointerPressesRef.current.clear();
    lastDesktopClickRef.current = null;
    touchPointsRef.current.clear();
    if (touchGestureRef.current?.kind === 'single' && touchGestureRef.current.longPressTimer) {
      clearTimeout(touchGestureRef.current.longPressTimer);
    }
    touchGestureRef.current = null;
    virtualMouseDragRef.current = null;
  };

  useEffect(() => {
    if (!isSurfaceVisible) return;
    const refresh = () => {
      invalidatePointerGeometryCache();
      setViewportGeometryRevision((current) => current + 1);
    };
    const invalidate = () => invalidatePointerGeometryCache();
    invalidate();
    const observer = typeof ResizeObserver === 'function'
      ? new ResizeObserver(refresh)
      : null;
    const stageEl = stageRef.current;
    const videoEl = videoRef.current;
    hasResizeObserverRef.current = Boolean(observer && stageEl && videoEl);
    if (stageEl) observer?.observe(stageEl);
    if (videoEl) {
      observer?.observe(videoEl);
      videoEl.addEventListener('resize', invalidate);
      videoEl.addEventListener('loadedmetadata', invalidate);
      videoEl.addEventListener('loadeddata', invalidate);
    }
    const ancestorObserver = typeof MutationObserver === 'function' && typeof document !== 'undefined'
      ? new MutationObserver(invalidate)
      : null;
    if (ancestorObserver) {
      if (document.documentElement) {
        ancestorObserver.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ['style', 'class'],
        });
      }
      let cursor: HTMLElement | null = stageEl;
      while (cursor && cursor !== document.documentElement) {
        ancestorObserver.observe(cursor, {
          attributes: true,
          attributeFilter: ['style', 'class'],
        });
        cursor = cursor.parentElement;
      }
      if (videoEl) {
        ancestorObserver.observe(videoEl, {
          attributes: true,
          attributeFilter: ['style', 'class'],
        });
      }
    }
    window.addEventListener('resize', refresh);
    window.addEventListener('scroll', invalidate, { capture: true, passive: true });
    window.addEventListener('pointerup', invalidate, { capture: true, passive: true });
    window.addEventListener('pointercancel', invalidate, { capture: true, passive: true });
    window.addEventListener('transitionend', invalidate, { capture: true, passive: true });
    window.addEventListener('animationend', invalidate, { capture: true, passive: true });
    return () => {
      hasResizeObserverRef.current = false;
      observer?.disconnect();
      ancestorObserver?.disconnect();
      if (videoEl) {
        videoEl.removeEventListener('resize', invalidate);
        videoEl.removeEventListener('loadedmetadata', invalidate);
        videoEl.removeEventListener('loadeddata', invalidate);
      }
      window.removeEventListener('resize', refresh);
      window.removeEventListener('scroll', invalidate, true);
      window.removeEventListener('pointerup', invalidate, true);
      window.removeEventListener('pointercancel', invalidate, true);
      window.removeEventListener('transitionend', invalidate, true);
      window.removeEventListener('animationend', invalidate, true);
    };
  }, [invalidatePointerGeometryCache, isSurfaceVisible, videoSurfaceKey]);

  useEffect(() => {
    invalidatePointerGeometryCache();
  }, [
    invalidatePointerGeometryCache,
    videoSurfaceKey,
    viewScale,
    viewport.x,
    viewport.y,
    viewport.scale,
    snapshot.displays,
    snapshot.selectedDisplayId,
    effectiveMenuBarHidden,
    nerdStatsOpen,
    filePanelOpen,
    fileDrawerMinimized,
    mediaPresented,
    controlNotice,
    mobileTextOpen,
    active,
    isSurfaceVisible,
    snapshot.mode,
    embedded,
    standalone,
    desktopMaximized,
    viewportGeometryRevision,
  ]);

  const clearSurfaceRecoveryCheck = useCallback(() => {
    if (recoveryTimerRef.current !== null) {
      clearTimeout(recoveryTimerRef.current);
      recoveryTimerRef.current = null;
    }
    if (recoveryFrameCallbackRef.current) {
      recoveryFrameCallbackRef.current.video.cancelVideoFrameCallback?.(
        recoveryFrameCallbackRef.current.id,
      );
      recoveryFrameCallbackRef.current = null;
    }
  }, []);

  const runSurfaceRecovery = useCallback(() => {
    clearSurfaceRecoveryCheck();
    setViewportGeometryRevision((current) => current + 1);
    surfaceRemountedForEpisodeRef.current = false;
    const stream = snapshotStreamRef.current;
    if (!stream || !isSurfaceVisibleRef.current) return;
    const videoTracks = typeof stream.getVideoTracks === 'function'
      ? stream.getVideoTracks()
      : [];
    if (videoTracks.length > 0 && videoTracks.every((track) => track.readyState === 'ended')) {
      if (retriedEndedStreamRef.current !== stream) {
        retriedEndedStreamRef.current = stream;
        clientRef.current?.retry();
      }
      return;
    }
    const video = videoRef.current;
    if (!video) return;
    if (video.srcObject !== stream) {
      video.srcObject = stream;
    }
    void Promise.resolve(video.play?.()).catch(() => {});

    let frameObserved = false;
    const hasRvfc = typeof video.requestVideoFrameCallback === 'function';
    if (hasRvfc) {
      const callbackId = video.requestVideoFrameCallback(() => {
        frameObserved = true;
        recoveryFrameCallbackRef.current = null;
      });
      recoveryFrameCallbackRef.current = { video, id: callbackId };
    }
    recoveryTimerRef.current = setTimeout(() => {
      recoveryTimerRef.current = null;
      if (recoveryFrameCallbackRef.current) {
        recoveryFrameCallbackRef.current.video.cancelVideoFrameCallback?.(
          recoveryFrameCallbackRef.current.id,
        );
        recoveryFrameCallbackRef.current = null;
      }
      if (!isSurfaceVisibleRef.current || snapshotStreamRef.current !== stream) return;
      const currentVideo = videoRef.current;
      if (!currentVideo || currentVideo !== video) return;
      const currentTracks = typeof stream.getVideoTracks === 'function'
        ? stream.getVideoTracks()
        : [];
      if (currentTracks.length > 0 && currentTracks.every((track) => track.readyState === 'ended')) {
        if (retriedEndedStreamRef.current !== stream) {
          retriedEndedStreamRef.current = stream;
          clientRef.current?.retry();
        }
        return;
      }
      if (frameObserved || surfaceRemountedForEpisodeRef.current) return;
      const hasLiveTrack = currentTracks.length === 0
        || currentTracks.some((track) => track.readyState !== 'ended');
      if (!hasLiveTrack) return;
      const looksWedged = currentVideo.paused
        || currentVideo.readyState < 2
        || currentVideo.videoWidth === 0
        || hasRvfc;
      if (looksWedged) {
        surfaceRemountedForEpisodeRef.current = true;
        setVideoSurfaceKey((current) => current + 1);
      }
    }, 500);
  }, [clearSurfaceRecoveryCheck]);

  useEffect(() => {
    const wasVisible = previousSurfaceVisibleRef.current;
    previousSurfaceVisibleRef.current = isSurfaceVisible;
    if (!isSurfaceVisible) {
      clearSurfaceRecoveryCheck();
      return;
    }
    if (!wasVisible) {
      runSurfaceRecovery();
    }
  }, [clearSurfaceRecoveryCheck, isSurfaceVisible, runSurfaceRecovery]);

  useEffect(() => () => clearSurfaceRecoveryCheck(), [clearSurfaceRecoveryCheck]);

  useEffect(() => {
    const release = () => {
      pendingDesktopFocusRestoreRef.current = false;
      stageFocusedRef.current = false;
      setStageFocused(false);
      releaseInputState();
    };
    const visibility = () => {
      if (document.visibilityState !== 'visible') {
        clearSurfaceRecoveryCheck();
        release();
        return;
      }
      if (isSurfaceVisibleRef.current) {
        runSurfaceRecovery();
      }
    };
    window.addEventListener('blur', release);
    window.addEventListener('pagehide', release);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      window.removeEventListener('blur', release);
      window.removeEventListener('pagehide', release);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [clearSurfaceRecoveryCheck, runSurfaceRecovery]);

  useEffect(() => {
    if (typeof document !== 'undefined' && isDesktopInputFocused()) {
      stageFocusedRef.current = true;
      setStageFocused(true);
    }
  }, [snapshot.inputEnabled, isSurfaceVisible]);

  useEffect(() => {
    if (
      typeof document === 'undefined'
      || (
        snapshot.state !== REMOTE_DESKTOP_STATE.SWITCHING_DISPLAY
        && !pendingDesktopFocusRestoreRef.current
        && !stageFocused
      )
    ) {
      return;
    }
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (target !== stageRef.current && target !== desktopExternalImeInputRef.current) {
        pendingDesktopFocusRestoreRef.current = false;
        if (stageFocusedRef.current) {
          stageFocusedRef.current = false;
          setStageFocused(false);
          releaseInputState();
        }
      }
    };
    document.addEventListener('focusin', onFocusIn, true);
    return () => document.removeEventListener('focusin', onFocusIn, true);
  }, [snapshot.state, snapshot.inputEnabled, desktopExternalImeActive, stageFocused]);

  mobileTextOpenRef.current = mobileTextOpen;
  clipboardSyncEnabledRef.current = clipboardSyncEnabled;
  targetPlatformRef.current = targetPlatform;

  const releaseFallbackSyntheticModifiers = (keepCodes?: ReadonlySet<string>) => {
    const client = clientRef.current;
    const held = [...fallbackSyntheticModifiersRef.current.entries()].reverse();
    for (const [code, mod] of held) {
      if (keepCodes?.has(code)) continue;
      fallbackSyntheticModifiersRef.current.delete(code);
      client?.key(mod.code, mod.key, false, false, { control: false, alt: false });
    }
  };

  const releaseFallbackInput = () => {
    const client = clientRef.current;
    const entries = [...fallbackForwardedKeysRef.current.entries()];
    fallbackForwardedKeysRef.current.clear();
    for (const [eventCode, entry] of entries) {
      forwardedRemoteKeyCodesRef.current.delete(eventCode);
      client?.key(entry.mappedCode, entry.mappedKey, false, false, entry.modifiers);
    }
    releaseFallbackSyntheticModifiers();
    if (fallbackUsedCommandBridgeRef.current) {
      fallbackUsedCommandBridgeRef.current = false;
      if (syntheticCommandControlRef.current) {
        releaseSyntheticCommandControl(false);
      }
    }
  };
  releaseFallbackInputRef.current = releaseFallbackInput;

  useEffect(() => {
    const token = captureTokenRef.current;
    const buildCaptureOptions = () => ({
      isSurfaceVisible: isSurfaceVisibleRef.current,
      mobileTextOpen: mobileTextOpenRef.current,
      panelEl: panelRef.current,
      stageEl: stageRef.current,
      imeEl: desktopExternalImeInputRef.current,
      activeElement: typeof document !== 'undefined' ? document.activeElement : null,
      doc: typeof document !== 'undefined' ? document : null,
    });
    const syncCapture = (windowBlurred = windowBlurredRef.current) => {
      windowBlurredRef.current = windowBlurred;
      const shouldCapture = !windowBlurred && shouldCaptureRemoteDesktopForFocus(buildCaptureOptions());
      const wasCapturing = shouldCaptureRef.current;
      shouldCaptureRef.current = shouldCapture;
      if (!shouldCapture && wasCapturing) {
        releaseFallbackInputRef.current();
      }
      if (captureController) {
        captureController.sync(windowBlurred);
      } else if (shouldCapture) {
        acquireRemoteDesktopCapture(token);
      } else {
        releaseRemoteDesktopCapture(token);
      }
    };
    const unregisterController = captureController
      ? captureController.registerPanel(hostKey, buildCaptureOptions)
      : null;
    const onFocusChange = () => syncCapture();
    const onWindowFocus = () => syncCapture(false);
    const onWindowBlur = () => syncCapture(true);
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.hidden) {
        syncCapture(true);
      } else {
        syncCapture(windowBlurredRef.current);
      }
    };
    const onFallbackPaste = (event: ClipboardEvent) => {
      if (!shouldCaptureRef.current || !inputEnabledRef.current || !clipboardSyncEnabledRef.current) {
        return;
      }
      const targetEl = event.target instanceof Element ? event.target : null;
      if (targetEl && (
        targetEl === stageRef.current
        || targetEl === desktopExternalImeInputRef.current
        || isRemoteDesktopImeInputElement(targetEl)
        || isRemoteDesktopLocalExcludedElement(targetEl, desktopExternalImeInputRef.current)
      )) {
        return;
      }
      const doc = typeof document !== 'undefined' ? document : null;
      const isNeutral = targetEl === null || targetEl === doc?.body || targetEl === doc?.documentElement;
      const insidePanel = Boolean(panelRef.current && targetEl && panelRef.current.contains?.(targetEl));
      if (!isNeutral && !insidePanel) return;
      onStagePasteRef.current(event);
    };
    const onFallbackKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || shouldDeferToStandaloneTabShortcut(event)) return;
      if (!shouldForwardFallbackRemoteDesktopShortcut(event, {
        shouldCapture: shouldCaptureRef.current,
        inputEnabled: inputEnabledRef.current,
        panelEl: panelRef.current,
        stageEl: stageRef.current,
        imeEl: desktopExternalImeInputRef.current,
        activeElement: typeof document !== 'undefined' ? document.activeElement : null,
        doc: typeof document !== 'undefined' ? document : null,
      })) {
        return;
      }
      const authoritativeEvent = {
        code: event.code,
        key: event.key,
        ctrlKey: event.getModifierState ? event.getModifierState('Control') : event.ctrlKey,
        altKey: event.getModifierState ? event.getModifierState('Alt') : event.altKey,
        shiftKey: event.getModifierState ? event.getModifierState('Shift') : event.shiftKey,
        metaKey: event.getModifierState ? event.getModifierState('Meta') : event.metaKey,
      };
      if (!inputEnabledRef.current) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      const activePasteShortcut = clipboardSyncEnabledRef.current
        && isRemoteDesktopActivePasteShortcut(authoritativeEvent);
      if (activePasteShortcut && shouldUseNativeRemoteDesktopPaste(authoritativeEvent)) {
        // Keep browser default intact so WebKit/Firefox dispatches native `paste`
        // without prompting, while isolating the chord from app keydown listeners.
        event.stopPropagation();
        if (!keepMobileKeyboardFocus()) {
          focusDesktopInputTarget('mouse');
        }
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const client = clientRef.current;
      const mapped = mapRemoteDesktopKeyboardEvent(authoritativeEvent, undefined, targetPlatformRef.current);
      if (!client || !mapped) return;
      const clipboardShortcut = !clipboardSyncEnabledRef.current
        ? null
        : activePasteShortcut
          ? REMOTE_DESKTOP_CLIPBOARD_SHORTCUT.PASTE
          : detectRemoteDesktopClipboardShortcut(authoritativeEvent, undefined, targetPlatformRef.current);
      const consumedByClipboard = Boolean(
        clipboardShortcut
        && !shouldForwardRemoteDesktopCopyKeystroke(authoritativeEvent, undefined, targetPlatformRef.current),
      );
      const isTranslated = !consumedByClipboard
        && Boolean(translateRemoteDesktopShortcut(authoritativeEvent, undefined, targetPlatformRef.current));
      const neededMods = (!consumedByClipboard && !isTranslated)
        ? resolveFallbackChordModifiers(authoritativeEvent, {
            appleController: commandBridge.appleController,
            targetPlatform: targetPlatformRef.current,
          })
        : [];
      const pressedNow: FallbackModifierKey[] = [];
      for (const mod of neededMods) {
        if (fallbackSyntheticModifiersRef.current.has(mod.code)) continue;
        if (client.key(mod.code, mod.key, true, false, {
          control: mod.code === 'ControlLeft',
          alt: mod.code === 'AltLeft',
        })) {
          fallbackSyntheticModifiersRef.current.set(mod.code, mod);
          pressedNow.push(mod);
        }
      }
      const commandBridgeWasActive = syntheticCommandControlRef.current;
      onKeyRef.current(event, true, true);
      if (!commandBridgeWasActive && syntheticCommandControlRef.current) {
        fallbackUsedCommandBridgeRef.current = true;
      }
      if (forwardedRemoteKeyCodesRef.current.has(event.code)) {
        fallbackForwardedKeysRef.current.set(event.code, {
          mappedCode: mapped.code,
          mappedKey: mapped.key,
          modifiers: mapped.modifiers,
          neededModCodes: neededMods.map((m) => m.code),
        });
      } else if (pressedNow.length > 0) {
        const stillNeeded = new Set<string>();
        for (const entry of fallbackForwardedKeysRef.current.values()) {
          for (const code of entry.neededModCodes) stillNeeded.add(code);
        }
        releaseFallbackSyntheticModifiers(stillNeeded);
      }
    };
    const onFallbackKeyUp = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (!event.code || !fallbackForwardedKeysRef.current.delete(event.code)) return;
      event.preventDefault();
      event.stopPropagation();
      if (inputEnabledRef.current) {
        onKeyRef.current(event, false, true);
      }
      const stillNeeded = new Set<string>();
      for (const entry of fallbackForwardedKeysRef.current.values()) {
        for (const code of entry.neededModCodes) stillNeeded.add(code);
      }
      releaseFallbackSyntheticModifiers(stillNeeded);
      if (fallbackForwardedKeysRef.current.size === 0 && fallbackUsedCommandBridgeRef.current) {
        fallbackUsedCommandBridgeRef.current = false;
        if (syntheticCommandControlRef.current) {
          releaseSyntheticCommandControl(false);
        }
      }
    };
    syncCapture(false);
    if (typeof document !== 'undefined') {
      document.addEventListener('focusin', onFocusChange, true);
      document.addEventListener('focusout', onFocusChange, true);
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', onWindowFocus);
      window.addEventListener('blur', onWindowBlur);
      window.addEventListener('keydown', onFallbackKeyDown, true);
      window.addEventListener('keyup', onFallbackKeyUp, true);
      window.addEventListener('paste', onFallbackPaste, true);
    }
    return () => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('focusin', onFocusChange, true);
        document.removeEventListener('focusout', onFocusChange, true);
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', onWindowFocus);
        window.removeEventListener('blur', onWindowBlur);
        window.removeEventListener('keydown', onFallbackKeyDown, true);
        window.removeEventListener('keyup', onFallbackKeyUp, true);
        window.removeEventListener('paste', onFallbackPaste, true);
      }
      shouldCaptureRef.current = false;
      releaseFallbackInputRef.current();
      if (unregisterController) {
        unregisterController();
      } else {
        releaseRemoteDesktopCapture(token);
      }
    };
  }, [captureController, hostKey, isSurfaceVisible, mobileTextOpen]);

  useEffect(() => {
    if (!isSurfaceVisible || mobileTextOpen) {
      hasAutoFocusedReadyRef.current = false;
      return;
    }
    if (!snapshot.inputEnabled || windowBlurredRef.current) return;
    if (hasAutoFocusedReadyRef.current || typeof document === 'undefined') return;
    const active = document.activeElement;
    const neutral = active === null || active === document.body || active === document.documentElement;
    if (!neutral) return;
    if (!shouldCaptureRemoteDesktopForFocus({
      isSurfaceVisible,
      mobileTextOpen,
      panelEl: panelRef.current,
      stageEl: stageRef.current,
      imeEl: desktopExternalImeInputRef.current,
      activeElement: active,
      doc: document,
    })) {
      return;
    }
    hasAutoFocusedReadyRef.current = true;
    focusDesktopInputTarget();
    if (isDesktopInputFocused()) {
      stageFocusedRef.current = true;
      setStageFocused(true);
    }
  }, [isSurfaceVisible, mobileTextOpen, snapshot.inputEnabled]);

  useEffect(() => {
    const wasEnabled = previousInputEnabledRef.current;
    previousInputEnabledRef.current = snapshot.inputEnabled;
    if (snapshot.inputEnabled || !wasEnabled) return;
    releaseFallbackInputRef.current();
    releaseAllHeldModifiers();
    releaseInputState();
    stopVirtualMouseEdgePan();
    if (touchRingPressRef.current?.longPressTimer) {
      clearTimeout(touchRingPressRef.current.longPressTimer);
    }
    touchRingPressRef.current = null;
    if (touchRingArmedTimerRef.current) {
      clearTimeout(touchRingArmedTimerRef.current);
      touchRingArmedTimerRef.current = null;
    }
    setTouchRingArmed(false);
  }, [snapshot.inputEnabled]);

  useEffect(() => {
    const stage = stageRef.current;
    const video = videoRef.current;
    const display = snapshot.displays.find((candidate) => (
      candidate.id === snapshot.selectedDisplayId
    ));
    const geometry = stage && video ? {
      stageWidth: stage.clientWidth,
      stageHeight: stage.clientHeight,
      contentWidth: video.offsetWidth,
      contentHeight: video.offsetHeight,
    } : null;
    // "Mount" isn't just this effect's very first run: a fresh connection's
    // own snapshot lands asynchronously, so the run that first sees a real
    // selected display (not the earlier one with none yet) is the one that
    // marks initialization done -- only after that does a later run mean a
    // real, later display/mode change that should reset to the default.
    const isMountRun = !hasResetViewportOnMountRef.current;
    const hasUsableGeometry = Boolean(
      geometry
      && geometry.stageWidth > 0
      && geometry.stageHeight > 0
      && geometry.contentWidth > 0
      && geometry.contentHeight > 0,
    );
    if (display && hasUsableGeometry) hasResetViewportOnMountRef.current = true;
    const previousGeometry = previousUsableGeometryRef.current;
    const geometryWidthChanged = !previousGeometry
      || geometry?.stageWidth !== previousGeometry.stageWidth
      || geometry?.contentWidth !== previousGeometry.contentWidth;
    const resetKey = [
      snapshot.selectedDisplayId ?? '',
      snapshot.layoutRevision,
      viewScale,
      mobileInputMode,
    ].join('|');
    const resetTrigger = viewportResetKeyRef.current !== null
      && viewportResetKeyRef.current !== resetKey;
    viewportResetKeyRef.current = resetKey;
    const nextViewport = mobileInputMode === 'mouse' && geometry && display && hasUsableGeometry
      ? (isMountRun || resetTrigger || geometryWidthChanged
        ? remoteDesktopMouseModeViewport(display, geometry)
        : clampRemoteDesktopViewport(viewportRef.current, geometry))
      // Mount already seeded viewportRef with any remembered scale for this
      // machine; only a later, real display/mode change resets to default --
      // a resize keeps whatever zoom and pan the person set.
      : isMountRun || !resetTrigger ? viewportRef.current : INITIAL_REMOTE_DESKTOP_VIEWPORT;
    viewportRef.current = nextViewport;
    setViewport(nextViewport);
    const shouldResetVirtualMouse = resetTrigger || !hasInitializedVirtualMouseRef.current;
    if (shouldResetVirtualMouse) virtualMouseResetPendingRef.current = true;
    if (stage && stage.clientWidth > 0 && stage.clientHeight > 0) {
      const center = { x: stage.clientWidth / 2, y: stage.clientHeight / 2 };
      const clampCoordinate = (value: number, max: number, fallback: number) => (
        Number.isFinite(value) ? Math.max(0, Math.min(max, value)) : fallback
      );
      const nextMouse = virtualMouseResetPendingRef.current
        ? center
        : {
          x: clampCoordinate(virtualMouseRef.current.x, stage.clientWidth, center.x),
          y: clampCoordinate(virtualMouseRef.current.y, stage.clientHeight, center.y),
        };
      virtualMouseResetPendingRef.current = false;
      hasInitializedVirtualMouseRef.current = true;
      virtualMouseRef.current = nextMouse;
      setVirtualMouse(nextMouse);
    }
    if (hasUsableGeometry && geometry) previousUsableGeometryRef.current = geometry;
    touchPointsRef.current.clear();
    if (touchGestureRef.current?.kind === 'single' && touchGestureRef.current.longPressTimer) {
      clearTimeout(touchGestureRef.current.longPressTimer);
    }
    touchGestureRef.current = null;
    virtualMouseDragRef.current = null;
    virtualMouseEdgePointRef.current = null;
    if (touchRingPressRef.current?.longPressTimer) {
      clearTimeout(touchRingPressRef.current.longPressTimer);
    }
    touchRingPressRef.current = null;
  }, [
    snapshot.selectedDisplayId,
    snapshot.layoutRevision,
    viewScale,
    mobileInputMode,
    viewportGeometryRevision,
  ]);

  // Remembers this machine's display scale locally, debounced so a live
  // pinch gesture doesn't write on every frame -- only once it settles.
  // Skips its own first run so it doesn't immediately write back the value
  // it (or the default) was just seeded with on mount.
  const skipFirstZoomPersistRef = useRef(true);
  useEffect(() => {
    if (skipFirstZoomPersistRef.current) {
      skipFirstZoomPersistRef.current = false;
      return;
    }
    const timer = setTimeout(() => {
      saveRemoteDesktopZoomPreference(machine.serverId, { viewScale, scale: viewport.scale });
    }, 400);
    return () => clearTimeout(timer);
  }, [machine.serverId, viewScale, viewport.scale]);

  const normalizedClientPoint = useCallback((
    clientX: number,
    clientY: number,
    precomputedGeometry?: {
      videoRect: DOMRect | null;
      metrics: ReturnType<typeof resolveCssZoomMetrics>;
    },
    forceFresh = false,
  ) => {
    const video = videoRef.current;
    if (!video || video.videoWidth <= 0 || video.videoHeight <= 0) return null;
    const geometry = precomputedGeometry ?? readPointerGeometry(forceFresh);
    const rect = geometry.videoRect ?? video.getBoundingClientRect();
    const metrics = geometry.metrics;
    const rectPt = clientPointToRectSpace(clientX, clientY, metrics);
    return mapRemoteDesktopVideoPoint({
      clientX: rectPt.x,
      clientY: rectPt.y,
      viewportLeft: rect.left,
      viewportTop: rect.top,
      viewportWidth: rect.width,
      viewportHeight: rect.height,
      videoWidth: video.videoWidth,
      videoHeight: video.videoHeight,
    });
  }, [readPointerGeometry]);

  const normalizedPoint = useCallback((event: PointerEvent | WheelEvent) => (
    normalizedClientPoint(event.clientX, event.clientY, undefined, true)
  ), [normalizedClientPoint]);

  const normalizedDesktopPointerPoint = useCallback((event: PointerEvent) => {
    const point = normalizedClientPoint(event.clientX, event.clientY, undefined, true);
    if (!point) return null;
    // A mouse lands where it is pointed; only a finger needs the wide edge
    // tolerance, which on a mouse swallowed every click near a border.
    return stickRemoteDesktopPointerToEdges(
      point,
      event.pointerType === 'touch'
        ? REMOTE_DESKTOP_POINTER_EDGE_STICKY_RATIO
        : REMOTE_DESKTOP_POINTER_EDGE_STICKY_RATIO_PRECISE,
    );
  }, [normalizedClientPoint]);

  const setMode = (mode: typeof REMOTE_DESKTOP_ACCESS_MODE[keyof typeof REMOTE_DESKTOP_ACCESS_MODE]) => {
    clientRef.current?.setMode(mode);
  };

  const retryConnection = () => {
    clientRef.current?.retry();
  };

  const isWebRtcUnavailable = snapshot.terminalReason === REMOTE_DESKTOP_CLIENT_ERROR.WEBRTC_UNAVAILABLE
    || snapshot.error === REMOTE_DESKTOP_CLIENT_ERROR.WEBRTC_UNAVAILABLE;

  const openInBrowser = async () => {
    const url = resolveRemoteDesktopBrowserOpenUrl(machine.serverId);
    if (!url) return;
    if (isNative()) {
      const { Browser } = await import('@capacitor/browser');
      await Browser.open({ url });
      return;
    }
    window.open(url, '_blank', 'noopener,noreferrer');
  };

  /**
   * Why the input-gated controls are greyed. The node reports what it is
   * waiting on; without this the whole toolbar simply goes dead and looks
   * broken — which is exactly how it was reported.
   */
  const inputBlockedHint = (): string | undefined => {
    if (snapshot.inputEnabled) return undefined;
    if (snapshot.mode !== REMOTE_DESKTOP_ACCESS_MODE.CONTROL) {
      return t('remote_desktop.input_blocked.no_control');
    }
    return t(`remote_desktop.input_blocked.${snapshot.inputBlocked ?? 'channels'}`);
  };

  const openDisplayModeMenu = (
    displayId: string,
    target: HTMLElement,
    clientX?: number,
    clientY?: number,
  ) => {
    const metrics = resolveCssZoomMetrics(document, window, target);
    const targetCss = domRectToCssLayoutRect(target.getBoundingClientRect(), metrics);
    const viewportCss = cssLayoutViewportSize(metrics, window);
    const requestedX = clientX && clientX > 0 ? clientX / metrics.cssZoom : targetCss.left;
    const requestedY = clientY && clientY > 0 ? clientY / metrics.cssZoom : targetCss.bottom;
    const menuWidth = Math.min(430, Math.max(216, viewportCss.width - 24));
    setDisplayModeMenu({
      displayId,
      x: Math.max(8, Math.min(requestedX, viewportCss.width - menuWidth - 12)),
      y: Math.max(8, Math.min(requestedY, viewportCss.height - 460)),
    });
  };

  const clearDisplayTabLongPress = (pointerId?: number) => {
    const pending = displayTabLongPressRef.current;
    if (!pending || (pointerId !== undefined && pending.pointerId !== pointerId)) return;
    clearTimeout(pending.timer);
    displayTabLongPressRef.current = null;
  };

  const beginDisplayTabLongPress = (event: PointerEvent, displayId: string) => {
    if (event.pointerType !== 'touch') return;
    clearDisplayTabLongPress();
    const target = event.currentTarget as HTMLElement;
    const start = { x: event.clientX, y: event.clientY };
    const pointerId = event.pointerId;
    const timer = setTimeout(() => {
      const pending = displayTabLongPressRef.current;
      if (!pending || pending.pointerId !== pointerId || pending.displayId !== displayId) return;
      displayTabLongPressRef.current = null;
      suppressDisplayTabClickRef.current = true;
      if (suppressDisplayTabClickTimerRef.current) {
        clearTimeout(suppressDisplayTabClickTimerRef.current);
      }
      suppressDisplayTabClickTimerRef.current = setTimeout(() => {
        suppressDisplayTabClickRef.current = false;
        suppressDisplayTabClickTimerRef.current = null;
      }, 1_000);
      if (inputEnabledRef.current) {
        void triggerHapticFeedback(20, 'medium');
      }
      openDisplayModeMenu(displayId, target, start.x, start.y);
    }, 550);
    displayTabLongPressRef.current = { displayId, pointerId, start, timer };
  };

  const moveDisplayTabLongPress = (event: PointerEvent) => {
    const pending = displayTabLongPressRef.current;
    if (!pending || pending.pointerId !== event.pointerId) return;
    if (Math.hypot(event.clientX - pending.start.x, event.clientY - pending.start.y) > 10) {
      clearDisplayTabLongPress(event.pointerId);
    }
  };

  const viewportGeometry = () => {
    const stage = stageRef.current;
    const video = videoRef.current;
    if (!stage || !video) return null;
    return {
      stageWidth: stage.clientWidth,
      stageHeight: stage.clientHeight,
      contentWidth: video.offsetWidth,
      contentHeight: video.offsetHeight,
    };
  };

  const commitViewport = (next: RemoteDesktopViewport) => {
    viewportRef.current = next;
    invalidatePointerGeometryCache();
    setViewport(next);
  };

  const commitVirtualMouse = (next: TouchPoint) => {
    virtualMouseRef.current = next;
    setVirtualMouse(next);
  };

  const virtualMouseClientPoint = (point = virtualMouseRef.current): TouchPoint | null => {
    const geometry = readPointerGeometry();
    if (!geometry.stageRect) return null;
    return stageLocalCssToClientPoint(point.x, point.y, geometry.stageRect, geometry.metrics);
  };

  const sendVirtualMouseMove = (point = virtualMouseRef.current) => {
    const clientPoint = virtualMouseClientPoint(point);
    if (!clientPoint) return;
    const normalized = normalizedClientPoint(clientPoint.x, clientPoint.y);
    if (normalized) clientRef.current?.pointerMove(normalized.x, normalized.y);
  };

  const scheduleAnimationFrame = (callback: FrameRequestCallback): number => {
    if (typeof requestAnimationFrame === 'function') return requestAnimationFrame(callback);
    return window.setTimeout(() => callback(performance.now()), 16);
  };

  const cancelScheduledAnimationFrame = (handle: number) => {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(handle);
    else window.clearTimeout(handle);
  };

  const stopVirtualMouseEdgePan = () => {
    if (virtualMouseEdgeFrameRef.current !== null) {
      cancelScheduledAnimationFrame(virtualMouseEdgeFrameRef.current);
      virtualMouseEdgeFrameRef.current = null;
    }
    virtualMouseEdgePointRef.current = null;
  };

  const startVirtualMouseEdgePan = () => {
    if (virtualMouseEdgeFrameRef.current !== null) return;
    let previous = performance.now();
    const tick: FrameRequestCallback = (now) => {
      virtualMouseEdgeFrameRef.current = null;
      const drag = virtualMouseDragRef.current;
      const point = virtualMouseEdgePointRef.current;
      const geometry = viewportGeometry();
      if (!drag || drag.kind !== 'move' || !point || !geometry) return;
      const result = panRemoteDesktopViewportAtEdge(
        viewportRef.current,
        point,
        now - previous,
        geometry,
      );
      previous = now;
      if (result.active) {
        commitViewport(result.viewport);
      }
      // Send once more after the viewport reaches its clamp. The previous
      // frame's transform is then visible in the DOM, so source coordinates
      // can reach the exact 0/1 edges instead of stopping a few pixels short.
      sendVirtualMouseMove(point);
      if (result.active) {
        virtualMouseEdgeFrameRef.current = scheduleAnimationFrame(tick);
      }
    };
    virtualMouseEdgeFrameRef.current = scheduleAnimationFrame(tick);
  };

  const localTouchPoint = (event: PointerEvent): TouchPoint | null => {
    const geometry = readPointerGeometry();
    if (!geometry.stageRect) return null;
    return clientPointToStageLocalCss(event.clientX, event.clientY, geometry.stageRect, geometry.metrics);
  };

  // Touch/virtual-mouse gestures have no browser modifier state of their own.
  // Reconcile against the mobile combo latch before synthesizing a click, so
  // a lost physical keyup is healed without dropping an intentional Ctrl/Shift
  // tap (for example Ctrl-click/right-click on macOS).
  const reconcileSyntheticClickModifiers = () => {
    const held = new Set(heldModifiersRef.current.map((key) => key.code));
    clientRef.current?.reconcileModifiers?.({
      control: held.has('ControlLeft') || held.has('ControlRight'),
      alt: held.has('AltLeft') || held.has('AltRight'),
      shift: held.has('ShiftLeft') || held.has('ShiftRight'),
      meta: held.has('MetaLeft') || held.has('MetaRight'),
    });
  };

  const sendTouchClick = (
    button: DesktopPointerButton,
    point: RemoteDesktopNormalizedPoint,
  ): boolean => {
    const client = clientRef.current;
    if (!client) return false;
    reconcileSyntheticClickModifiers();
    let sent = false;
    if (snapshot.atomicButtonClick) {
      sent = client.pointerClick(button, point.x, point.y);
    } else if (client.pointerButton(button, true, point.x, point.y)) {
      if (client.pointerButton(button, false, point.x, point.y)) {
        sent = true;
      } else {
        client.releasePointerButtons();
      }
    }
    if (sent) releaseOneShotModifiers();
    return sent;
  };

  const beginVirtualMouseMove = (event: PointerEvent) => {
    const point = localTouchPoint(event);
    if (!point || !snapshot.inputEnabled) return;
    event.preventDefault();
    event.stopPropagation();
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
    virtualMouseDragRef.current = {
      kind: 'move',
      pointerId: event.pointerId,
      start: point,
      origin: virtualMouseRef.current,
    };
  };

  const beginVirtualMouseWheel = (event: PointerEvent) => {
    const point = localTouchPoint(event);
    if (!point || !snapshot.inputEnabled) return;
    event.preventDefault();
    event.stopPropagation();
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
    virtualMouseDragRef.current = {
      kind: 'wheel',
      pointerId: event.pointerId,
      lastY: point.y,
    };
  };

  const onVirtualMouseMove = (event: PointerEvent) => {
    const drag = virtualMouseDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const point = localTouchPoint(event);
    const stage = stageRef.current;
    if (!point || !stage) return;
    event.preventDefault();
    event.stopPropagation();
    if (drag.kind === 'wheel') {
      const delta = point.y - drag.lastY;
      drag.lastY = point.y;
      if (Math.abs(delta) >= 0.5) {
        const clientPoint = virtualMouseClientPoint();
        const normalized = clientPoint
          ? normalizedClientPoint(clientPoint.x, clientPoint.y)
          : null;
        if (normalized) clientRef.current?.wheel(0, delta * 8, normalized.x, normalized.y);
      }
      return;
    }
    const next = {
      x: Math.max(0, Math.min(stage.clientWidth,
        drag.origin.x + point.x - drag.start.x)),
      y: Math.max(0, Math.min(stage.clientHeight,
        drag.origin.y + point.y - drag.start.y)),
    };
    commitVirtualMouse(next);
    virtualMouseEdgePointRef.current = next;
    sendVirtualMouseMove(next);
    const geometry = viewportGeometry();
    if (geometry) {
      const edge = panRemoteDesktopViewportAtEdge(
        viewportRef.current,
        next,
        16,
        geometry,
      );
      if (edge.active) commitViewport(edge.viewport);
    }
    startVirtualMouseEdgePan();
  };

  const endVirtualMouseDrag = (event: PointerEvent) => {
    const drag = virtualMouseDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    virtualMouseDragRef.current = null;
    stopVirtualMouseEdgePan();
  };

  const onVirtualMouseButton = (
    event: PointerEvent,
    button: VirtualMouseButton,
    down: boolean,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    if (down) {
      if (heldVirtualButtonsRef.current.has(event.pointerId)) return;
      const clientPoint = virtualMouseClientPoint();
      const normalized = clientPoint
        ? normalizedClientPoint(clientPoint.x, clientPoint.y)
        : null;
      reconcileSyntheticClickModifiers();
      if (normalized && clientRef.current?.pointerButton(
        button,
        true,
        normalized.x,
        normalized.y,
      )) {
        heldVirtualButtonsRef.current.set(event.pointerId, button);
        (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
      }
      return;
    }
    const held = heldVirtualButtonsRef.current.get(event.pointerId);
    if (!held) return;
    heldVirtualButtonsRef.current.delete(event.pointerId);
    const clientPoint = virtualMouseClientPoint();
    const normalized = clientPoint
      ? normalizedClientPoint(clientPoint.x, clientPoint.y)
      : null;
    clientRef.current?.pointerButton(
      held,
      false,
      normalized?.x,
      normalized?.y,
    );
  };

  const cancelVirtualMousePointer = (event: PointerEvent) => {
    endVirtualMouseDrag(event);
    onVirtualMouseButton(event, 'left', false);
  };

  /**
   * Fires `button` wherever the ring/virtual-mouse currently sits -- shared
   * by a plain tap (left) and a long-press (right) so both click exactly
   * where the ring is visually resting, not wherever the finger first
   * touched down.
   */
  const sendVirtualMouseClick = (button: DesktopPointerButton) => {
    const clientPoint = virtualMouseClientPoint();
    const normalized = clientPoint ? normalizedClientPoint(clientPoint.x, clientPoint.y) : null;
    if (normalized) sendTouchClick(button, normalized);
  };

  /** Brief ring flash confirming a long-press just fired the right click --
   * cleared on a timer, not by the next gesture, so it always reads as a
   * momentary confirmation rather than a mode the user has to back out of. */
  const flashTouchRingArmed = () => {
    if (touchRingArmedTimerRef.current) clearTimeout(touchRingArmedTimerRef.current);
    setTouchRingArmed(true);
    touchRingArmedTimerRef.current = setTimeout(() => {
      touchRingArmedTimerRef.current = null;
      setTouchRingArmed(false);
    }, 380);
  };

  // Touch mode's draggable cursor ring. A press on the ring always starts a
  // relative move (identical math to the mouse-mode handle, via
  // beginVirtualMouseMove/onVirtualMouseMove/endVirtualMouseDrag) plus a
  // long-press timer. Movement before the timer is a plain cursor move; the
  // timer arms the ring, after which movement drags with the left button
  // held and a release without movement right-clicks; a tap that did
  // neither left-clicks.
  const beginTouchRing = (event: PointerEvent) => {
    if (!snapshot.inputEnabled) return;
    const point = localTouchPoint(event);
    if (!point) return;
    beginVirtualMouseMove(event);
    const press: TouchRingPress = {
      pointerId: event.pointerId,
      start: point,
      last: point,
      moved: false,
      longPressFired: false,
      dragging: false,
      longPressTimer: null,
    };
    press.longPressTimer = setTimeout(() => {
      if (touchRingPressRef.current !== press || press.moved || !inputEnabledRef.current) return;
      press.longPressFired = true;
      // Armed for as long as it is held, not a momentary flash.
      if (touchRingArmedTimerRef.current) clearTimeout(touchRingArmedTimerRef.current);
      touchRingArmedTimerRef.current = null;
      setTouchRingArmed(true);
      void triggerHapticFeedback(20, 'medium');
    }, TOUCH_LONG_PRESS_MS);
    touchRingPressRef.current = press;
  };

  /** Presses or releases the left button where the ring's cursor sits. */
  const sendTouchRingLeftButton = (down: boolean): boolean => {
    if (down) reconcileSyntheticClickModifiers();
    const clientPoint = virtualMouseClientPoint();
    const normalized = clientPoint ? normalizedClientPoint(clientPoint.x, clientPoint.y) : null;
    if (down && !normalized) return false;
    return Boolean(clientRef.current?.pointerButton('left', down, normalized?.x, normalized?.y));
  };

  const onTouchRingMove = (event: PointerEvent) => {
    const press = touchRingPressRef.current;
    if (press && press.pointerId === event.pointerId) {
      const point = localTouchPoint(event);
      if (point && !press.longPressFired && !press.moved
        && Math.hypot(point.x - press.start.x, point.y - press.start.y) > 6) {
        press.moved = true;
        if (press.longPressTimer) clearTimeout(press.longPressTimer);
      } else if (point && press.longPressFired && !press.dragging
        && Math.hypot(point.x - press.last.x, point.y - press.last.y) > 6) {
        // Held, then moved: press the left button where the cursor rests
        // before it moves, so the remote sees a drag from that spot.
        press.dragging = sendTouchRingLeftButton(true);
      }
      if (point && !press.longPressFired) press.last = point;
    }
    onVirtualMouseMove(event);
  };

  const endTouchRing = (event: PointerEvent) => {
    const press = touchRingPressRef.current;
    if (press?.longPressTimer) clearTimeout(press.longPressTimer);
    touchRingPressRef.current = null;
    endVirtualMouseDrag(event);
    if (!press || press.pointerId !== event.pointerId) return;
    if (press.longPressFired) setTouchRingArmed(false);
    if (press.dragging) {
      sendTouchRingLeftButton(false);
    } else if (press.longPressFired) {
      sendVirtualMouseClick('right');
      flashTouchRingArmed();
    } else if (!press.moved) {
      sendVirtualMouseClick('left');
    }
  };

  const cancelTouchRing = (event: PointerEvent) => {
    const press = touchRingPressRef.current;
    if (press?.longPressTimer) clearTimeout(press.longPressTimer);
    touchRingPressRef.current = null;
    endVirtualMouseDrag(event);
    if (!press || press.pointerId !== event.pointerId) return;
    if (press.longPressFired) setTouchRingArmed(false);
    // A drag the browser took away still ends: never leave the button down.
    if (press.dragging) sendTouchRingLeftButton(false);
  };

  const beginTwoFingerGesture = () => {
    if (touchGestureRef.current?.kind === 'single' && touchGestureRef.current.longPressTimer) {
      clearTimeout(touchGestureRef.current.longPressTimer);
    }
    const points = [...touchPointsRef.current.values()];
    if (points.length < 2) return;
    const [first, second] = points;
    const center = { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 };
    touchGestureRef.current = {
      kind: 'two-finger',
      phase: 'pending',
      initialCenter: center,
      initialDistance: Math.max(1, Math.hypot(second.x - first.x, second.y - first.y)),
      viewport: viewportRef.current,
      lastCenter: center,
    };
  };

  /** Two-finger scroll: send the center point's frame-to-frame movement to
   * the remote as wheel deltas, the same "content follows the finger"
   * direction touch panning already uses elsewhere in this file -- drag up,
   * the remote scrolls down (revealing what is below), like scrolling a
   * page directly with a finger rather than a trackpad's inverted wheel. */
  const sendTwoFingerScroll = (gesture: TouchTwoFingerGesture, center: TouchPoint) => {
    if (!snapshot.inputEnabled) {
      gesture.lastCenter = center;
      return;
    }
    const dx = center.x - gesture.lastCenter.x;
    const dy = center.y - gesture.lastCenter.y;
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
      gesture.lastCenter = center;
      return;
    }
    // Keep lastCenter intact across sub-threshold frames so slow 120Hz
    // two-finger drags accumulate until crossing 0.5px instead of dropping.
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return;
    const geometry = readPointerGeometry();
    if (!geometry.stageRect) {
      gesture.lastCenter = center;
      return;
    }
    const clientPt = stageLocalCssToClientPoint(center.x, center.y, geometry.stageRect, geometry.metrics);
    const normalized = normalizedClientPoint(clientPt.x, clientPt.y, geometry);
    if (!normalized) {
      gesture.lastCenter = center;
      return;
    }
    gesture.lastCenter = center;
    clientRef.current?.wheel(
      clampRemoteDesktopWheelDelta(-dx, TOUCH_TWO_FINGER_SCROLL_GAIN),
      clampRemoteDesktopWheelDelta(-dy, TOUCH_TWO_FINGER_SCROLL_GAIN),
      normalized.x,
      normalized.y,
    );
  };

  const onTouchDown = (event: PointerEvent) => {
    const point = localTouchPoint(event);
    if (!point) return;
    event.preventDefault();
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
    touchPointsRef.current.set(event.pointerId, point);
    if (touchPointsRef.current.size === 1) {
      const gesture: TouchSingleGesture = {
        kind: 'single',
        pointerId: event.pointerId,
        start: point,
        startedAt: performance.now(),
        moved: false,
        longPressFired: false,
        longPressTimer: null,
        viewport: viewportRef.current,
      };
      gesture.longPressTimer = setTimeout(() => {
        const current = touchGestureRef.current;
        if (current !== gesture || current.moved || !stageRef.current || !snapshot.inputEnabled || !inputEnabledRef.current) return;
        const geometry = readPointerGeometry(true);
        if (!geometry.stageRect) return;
        const clientPt = stageLocalCssToClientPoint(current.start.x, current.start.y, geometry.stageRect, geometry.metrics);
        const normalized = normalizedClientPoint(clientPt.x, clientPt.y, geometry);
        if (!normalized) return;
        current.longPressFired = true;
        lastTouchTapRef.current = null;
        lastTouchRemotePointRef.current = normalized;
        sendTouchClick('right', normalized);
        // The ring is the touch-mode cursor now, not just the drag handle --
        // a long-press anywhere on the screen right-clicks there, so the ring
        // needs to jump there too, with the same brief confirmation flash a
        // long-press directly on the ring gives.
        commitVirtualMouse(current.start);
        flashTouchRingArmed();
        void triggerHapticFeedback(20, 'medium');
      }, TOUCH_LONG_PRESS_MS);
      touchGestureRef.current = gesture;
    } else {
      beginTwoFingerGesture();
    }
  };

  const onTouchMove = (event: PointerEvent) => {
    const point = localTouchPoint(event);
    if (!point || !touchPointsRef.current.has(event.pointerId)) return;
    event.preventDefault();
    touchPointsRef.current.set(event.pointerId, point);
    const geometry = viewportGeometry();
    const gesture = touchGestureRef.current;
    if (!geometry || !gesture) return;
    const points = [...touchPointsRef.current.values()];
    if (points.length >= 2 && gesture.kind === 'two-finger') {
      const [first, second] = points;
      const distance = Math.max(1, Math.hypot(second.x - first.x, second.y - first.y));
      const center = { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 };

      if (gesture.phase === 'pending') {
        const distanceDelta = Math.abs(distance - gesture.initialDistance);
        const centerDelta = Math.hypot(
          center.x - gesture.initialCenter.x,
          center.y - gesture.initialCenter.y,
        );
        if (distanceDelta < TOUCH_TWO_FINGER_CLASSIFY_PX && centerDelta < TOUCH_TWO_FINGER_CLASSIFY_PX) {
          return; // Still just two fingers landing imperfectly together.
        }
        gesture.phase = distanceDelta > centerDelta ? 'pinch' : 'scroll';
        if (gesture.phase === 'scroll') {
          // This move becomes the scroll baseline; deltas start from the next one.
          gesture.lastCenter = center;
          return;
        }
      }

      if (gesture.phase === 'pinch') {
        commitViewport(viewportFromRemoteDesktopPinch(
          gesture.viewport,
          gesture.initialCenter,
          center,
          gesture.viewport.scale * distance / gesture.initialDistance,
          geometry,
        ));
        return;
      }

      sendTwoFingerScroll(gesture, center);
    } else if (points.length === 1 && gesture.kind === 'single'
      && gesture.pointerId === event.pointerId) {
      const dx = point.x - gesture.start.x;
      const dy = point.y - gesture.start.y;
      if (Math.hypot(dx, dy) > 6 && !gesture.moved) {
        gesture.moved = true;
        if (gesture.longPressTimer) clearTimeout(gesture.longPressTimer);
      }
      if (gesture.moved) {
        commitViewport(clampRemoteDesktopViewport({
          ...gesture.viewport,
          x: gesture.viewport.x + dx,
          y: gesture.viewport.y + dy,
        }, geometry));
      }
    }
  };

  const onTouchEnd = (event: PointerEvent, canceled = false) => {
    const point = localTouchPoint(event);
    const gesture = touchGestureRef.current;
    if (gesture?.kind === 'single' && gesture.longPressTimer) {
      clearTimeout(gesture.longPressTimer);
    }
    const shouldClick = !canceled && point && gesture?.kind === 'single'
      && gesture.pointerId === event.pointerId
      && !gesture.moved
      && !gesture.longPressFired
      && performance.now() - gesture.startedAt <= 600;
    touchPointsRef.current.delete(event.pointerId);
    if (shouldClick) {
      const normalized = normalizedPoint(event);
      if (normalized) {
        const now = performance.now();
        const previous = lastTouchTapRef.current;
        const doubleTap = previous
          && now - previous.at <= TOUCH_DOUBLE_TAP_MS
          && Math.hypot(point.x - previous.point.x, point.y - previous.point.y)
            <= TOUCH_DOUBLE_TAP_DISTANCE_PX;
        const target = doubleTap ? previous.normalized : normalized;
        lastTouchRemotePointRef.current = target;
        sendTouchClick('left', target);
        // Tapping the screen moves the mouse there too -- the ring should
        // land on whichever point actually got clicked, which on a
        // double-tap is the first tap's position, not this second one.
        commitVirtualMouse(doubleTap ? previous.point : point);
        lastTouchTapRef.current = doubleTap ? null : {
          at: now,
          point,
          normalized,
        };
      }
    }
    const remaining = [...touchPointsRef.current.entries()];
    if (remaining.length === 1) {
      const [pointerId, remainingPoint] = remaining[0];
      touchGestureRef.current = {
        kind: 'single',
        pointerId,
        start: remainingPoint,
        startedAt: performance.now(),
        moved: true,
        longPressFired: false,
        longPressTimer: null,
        viewport: viewportRef.current,
      };
    } else if (remaining.length >= 2) {
      beginTwoFingerGesture();
    } else {
      touchGestureRef.current = null;
    }
  };

  const changeZoom = (delta: number) => {
    const geometry = viewportGeometry();
    if (!geometry) return;
    const current = viewportRef.current;
    commitViewport(clampRemoteDesktopViewport({
      ...current,
      scale: current.scale + delta,
    }, geometry));
  };

  useEffect(() => {
    if (!nerdStatsOpen || !isSurfaceVisible) return;
    let timer: ReturnType<typeof setInterval> | null = null;
    const stopTimer = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    const syncDiagnostics = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      // Only sync while the diagnostics drawer and panel are visible so normal pointer traffic
      // never triggers 1 Hz panel-wide re-renders.
      setPointerMovesSeen((current) => (
        current === pointerMovesSeenRef.current ? current : pointerMovesSeenRef.current
      ));
      setPointerMovesUnmapped((current) => (
        current === pointerMovesUnmappedRef.current ? current : pointerMovesUnmappedRef.current
      ));
      setPointerMovesIngress((current) => (
        current === pointerMovesIngressRef.current ? current : pointerMovesIngressRef.current
      ));
      setPointerMovesOutside((current) => (
        current === pointerMovesOutsideRef.current ? current : pointerMovesOutsideRef.current
      ));
      setPointerMoveIngressBySource((current) => {
        const next = pointerMoveIngressBySourceRef.current;
        return (Object.keys(next) as DesktopPointerMoveSource[]).every(
          (source) => current[source] === next[source],
        ) ? current : { ...next };
      });
    };
    const arm = () => {
      stopTimer();
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      syncDiagnostics();
      timer = setInterval(syncDiagnostics, 1_000);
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
  }, [nerdStatsOpen, isSurfaceVisible]);

  const sendDesktopPointerMove = useCallback((
    clientX: number,
    clientY: number,
    source: DesktopPointerMoveSource,
  ) => {
    pointerMovesIngressRef.current += 1;
    pointerMoveIngressBySourceRef.current[source] += 1;
    const now = performance.now();
    const lastMove = lastDesktopPointerMoveRef.current;
    if (lastMove && lastMove.x === clientX && lastMove.y === clientY && now - lastMove.at < 16) {
      return;
    }
    lastDesktopPointerMoveRef.current = { x: clientX, y: clientY, at: now };
    const geometry = readPointerGeometry();
    const stageRect = geometry.stageRect;
    if (!stageRect) return;
    const stagePt = clientPointToRectSpace(clientX, clientY, geometry.metrics);
    if (stagePt.x < stageRect.left || stagePt.y < stageRect.top
      || stagePt.x > stageRect.right || stagePt.y > stageRect.bottom) {
      pointerMovesOutsideRef.current += 1;
      return;
    }
    // The file window floats ON TOP of the desktop, so being inside the stage
    // rect no longer means the pointer is on the desktop. Dragging or resizing
    // that window was also driving the remote cursor, which is what made the
    // remote screen flicker and the drag feel like it kept breaking.
    //
    // Hit-testing rather than `event.target` on purpose: pointer capture
    // retargets events to the dragged window even when the pointer is over the
    // desktop, which is why target ownership was rejected here originally.
    // `elementFromPoint` is pure geometry, so it answers the occlusion
    // question without inheriting that problem.
    if (
      (typeof document !== 'undefined' && document.documentElement.classList.contains(WINDOW_DRAGGING_CLASS))
      || isPointOverRemoteDesktopOverlay(clientX, clientY)
    ) {
      pointerMovesOutsideRef.current += 1;
      return;
    }
    pointerMovesSeenRef.current += 1;
    const normalized = normalizedClientPoint(clientX, clientY, geometry);
    const point = normalized && stickRemoteDesktopPointerToEdges(
      normalized,
      REMOTE_DESKTOP_POINTER_EDGE_STICKY_RATIO_PRECISE,
    );
    if (!point) {
      pointerMovesUnmappedRef.current += 1;
      return;
    }
    clientRef.current?.pointerMove(point.x, point.y);
  }, [normalizedClientPoint]);

  useEffect(() => {
    if (!isSurfaceVisible || !inputActive || !snapshot.inputEnabled) return;
    const onWindowMouseMove = (event: globalThis.MouseEvent) => {
      sendDesktopPointerMove(event.clientX, event.clientY, 'window-mouse');
    };
    const onWindowPointerMove = (event: globalThis.PointerEvent) => {
      if (event.pointerType === 'touch') return;
      sendDesktopPointerMove(event.clientX, event.clientY, 'window-pointer');
    };
    // Capture before floating-window drag/gesture owners or descendants can
    // stop propagation. Coordinates, not event.target ownership, decide
    // whether the pointer is over the presented desktop.
    window.addEventListener('mousemove', onWindowMouseMove, {
      capture: true,
      passive: true,
    });
    window.addEventListener('pointermove', onWindowPointerMove, {
      capture: true,
      passive: true,
    });
    return () => {
      window.removeEventListener('mousemove', onWindowMouseMove, true);
      window.removeEventListener('pointermove', onWindowPointerMove, true);
    };
  }, [inputActive, isSurfaceVisible, sendDesktopPointerMove, snapshot.inputEnabled]);

  const onStagePointerMove = (event: PointerEvent) => {
    if (event.pointerType === 'touch') {
      onTouchMove(event);
      return;
    }
    // The stage owns ordinary desktop hover. Some WebKit/native-wrapper
    // combinations only deliver window-level pointer/mouse moves while a
    // button is captured, which made hover stop while drag still worked.
    sendDesktopPointerMove(event.clientX, event.clientY, 'stage-pointer');
  };

  const onStageMouseMove = (event: MouseEvent) => {
    sendDesktopPointerMove(event.clientX, event.clientY, 'stage-mouse');
  };

  const onInputSurfacePointerMove = (event: PointerEvent) => {
    if (event.pointerType === 'touch') {
      onTouchMove(event);
    } else {
      sendDesktopPointerMove(event.clientX, event.clientY, 'surface-pointer');
    }
    // This is the browser hit surface above the native video compositor. Own
    // the target phase here; window capture remains a fallback and the stage
    // must not consume the same compatibility event a third time.
    event.stopPropagation();
  };

  const onInputSurfaceMouseMove = (event: MouseEvent) => {
    sendDesktopPointerMove(event.clientX, event.clientY, 'surface-mouse');
    event.stopPropagation();
  };

  const suppressCommandControlForMiddleDrag = () => {
    const client = clientRef.current;
    if (!client) return;
    const commandCodes = new Set(forwardedCommandCodesRef.current);
    if (syntheticCommandControlRef.current) commandCodes.add(commandBridge.code);
    let released = true;
    for (const code of commandCodes) {
      suppressedCommandCodesRef.current.add(code);
      if (!client.key(code, commandBridge.key, false, false, { control: false, alt: false })) {
        released = false;
      }
    }
    forwardedCommandCodesRef.current.clear();
    syntheticCommandControlRef.current = false;
    if (!released) client.releaseAll();
  };

  // A failed release send (channel transiently not open) must not be treated
  // as done: the client's own contract says a failed up can be retried, and
  // the caller here has no future retry point since syntheticCommandControlRef
  // is what gates whether the command code is still considered forwarded. Fall
  // back to releaseAll() -- exactly the same rescue suppressCommandControlForMiddleDrag
  // uses above -- so a dropped release message cannot leave Control (or, on a
  // macOS target, Command) physically stuck down on the remote host for the
  // rest of the session.
  /**
   * A Command chord that sent nothing is the browser keeping its own
   * shortcut. Outside fullscreen it acts on Command+T/N/W itself and never
   * tells the page the letter was pressed, so all the remote gets is a
   * modifier going down and up alone -- measured against a real Mac: the
   * Command press lands, the letter never does. Said out loud once, after it
   * has happened twice, rather than leaving "this shortcut does nothing on
   * the remote" to be guessed at.
   */
  const noteCommandChordOutcome = () => {
    const keysInChord = commandChordKeysRef.current;
    commandChordKeysRef.current = 0;
    if (
      keysInChord > 0 ||
      insideFullscreen ||
      !fullscreen.supported ||
      isPcAppDesktop() ||
      isElectronPcApp()
    ) {
      return;
    }
    swallowedCommandChordsRef.current += 1;
    if (swallowedCommandChordsRef.current < 2 || browserShortcutHintShownRef.current) return;
    browserShortcutHintShownRef.current = true;
    const id = Date.now();
    setControlNotice({ id, text: t('remote_desktop.browser_shortcut_hint') });
    if (browserShortcutHintTimerRef.current) clearTimeout(browserShortcutHintTimerRef.current);
    browserShortcutHintTimerRef.current = setTimeout(() => {
      browserShortcutHintTimerRef.current = null;
      setControlNotice((current) => (current?.id === id ? null : current));
    }, CONTROL_NOTICE_MS);
  };

  const releaseSyntheticCommandControl = (altKey: boolean) => {
    const client = clientRef.current;
    if (!client) return;
    const released = client.key(commandBridge.code, commandBridge.key, false, false, { control: false, alt: altKey });
    syntheticCommandControlRef.current = false;
    if (!released) client.releaseAll();
  };

  /**
   * The hidden field the phone keyboard is typing into, while it is up. It
   * keeps the focus for as long as the keyboard is open: every path that
   * would move the focus elsewhere closes the keyboard.
   */
  const mobileKeyboardField = (): HTMLTextAreaElement | null => (
    mobileTextOpen && mobileKeyboardTab === 'ime' ? mobileTextInputRef.current : null
  );

  const keepMobileKeyboardFocus = (): boolean => {
    const field = mobileKeyboardField();
    if (!field) return false;
    if (document.activeElement !== field) field.focus({ preventScroll: true });
    return true;
  };

  const reconcileBrowserModifiers = (
    event: Pick<KeyboardEvent, 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'> & {
      getModifierState?: (keyArg: string) => boolean;
    },
    exceptCode?: string,
  ) => {
    const client = clientRef.current;
    if (!client?.reconcileModifiers) return;
    const modifier = (name: string, fallback: boolean) => (
      event.getModifierState ? event.getModifierState(name) : fallback
    );
    const ctrlKey = modifier('Control', event.ctrlKey);
    const altKey = modifier('Alt', event.altKey);
    const shiftKey = modifier('Shift', event.shiftKey);
    const metaKey = modifier('Meta', event.metaKey);
    const controlAsCommand = !commandBridge.appleController && targetPlatform === 'macos';
    client.reconcileModifiers({
      control: commandBridge.translateToControl
        ? (ctrlKey || metaKey)
        : (!controlAsCommand && ctrlKey),
      alt: altKey,
      shift: shiftKey,
      // Keep the controller's physical Meta state (and Win/Linux Ctrl when
      // mapped to Command on macOS) held across chords and clicks.
      meta: controlAsCommand ? (ctrlKey || metaKey) : metaKey,
    }, exceptCode);
  };

  const resetDesktopExternalImeState = (input = desktopExternalImeInputRef.current) => {
    desktopExternalImeComposingRef.current = false;
    desktopExternalImeLastCompositionRef.current = null;
    if (input) input.value = '';
  };

  const isDesktopInputFocused = (): boolean => {
    if (typeof document === 'undefined') return false;
    const active = document.activeElement;
    return Boolean(
      active
      && (active === stageRef.current || active === desktopExternalImeInputRef.current),
    );
  };

  const isDesktopFocusRestoreEligible = (): boolean => {
    if (typeof document === 'undefined') return false;
    const active = document.activeElement;
    return active === null
      || active === document.body
      || active === stageRef.current
      || active === desktopExternalImeInputRef.current;
  };

  const focusDesktopInputTarget = (pointerType?: string) => {
    if (keepMobileKeyboardFocus()) return;
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    const isTouch = pointerType === 'touch'
      || (
        pointerType === undefined
        && lastDesktopPointerTypeRef.current === 'touch'
        && active !== desktopExternalImeInputRef.current
      );
    const target = !isTouch && desktopExternalImeActiveRef.current && desktopExternalImeInputRef.current
      ? desktopExternalImeInputRef.current
      : stageRef.current;
    target?.focus({ preventScroll: true });
  };

  const submitDesktopExternalImeText = (value: string) => {
    const client = clientRef.current;
    if (!client || !snapshot.inputEnabled || !value) return;
    const { text, enter } = splitRemoteDesktopMobileTextEnter(value);
    if (text) client.text(text);
    if (enter) {
      sendRemoteDesktopChord(
        [{ code: 'Enter', key: 'Enter' }],
        (code, key, down, repeat, modifiers) => client.key(code, key, down, repeat, modifiers),
        () => client.releaseAll(),
      );
    }
  };

  useEffect(() => {
    const wasActive = previousDesktopExternalImeActiveRef.current;
    const wasState = previousSnapshotStateRef.current;
    previousDesktopExternalImeActiveRef.current = desktopExternalImeActive;
    previousSnapshotStateRef.current = snapshot.state;

    if (snapshot.state === REMOTE_DESKTOP_STATE.SWITCHING_DISPLAY) {
      if (wasState !== REMOTE_DESKTOP_STATE.SWITCHING_DISPLAY) {
        const wasFocused = stageFocusedRef.current || isDesktopInputFocused();
        if (wasFocused && !mobileTextOpen && isSurfaceVisible) {
          pendingDesktopFocusRestoreRef.current = true;
        }
      }
      if (wasActive && !desktopExternalImeActive) {
        resetDesktopExternalImeState();
      }
      if (!isDesktopInputFocused() && stageFocusedRef.current) {
        stageFocusedRef.current = false;
        setStageFocused(false);
      }
      return;
    }

    if (!snapshot.inputEnabled || mobileTextOpen || !isSurfaceVisible) {
      pendingDesktopFocusRestoreRef.current = false;
      if (wasActive) {
        resetDesktopExternalImeState();
      }
      if (stageFocusedRef.current && (!isDesktopInputFocused() || !snapshot.inputEnabled || mobileTextOpen || !isSurfaceVisible)) {
        stageFocusedRef.current = false;
        setStageFocused(false);
        if (wasActive && snapshot.inputEnabled) {
          releaseInputState();
        }
      }
      return;
    }

    if (pendingDesktopFocusRestoreRef.current) {
      const canRestore = snapshot.state === REMOTE_DESKTOP_STATE.DIRECT
        || snapshot.state === REMOTE_DESKTOP_STATE.RELAYED;
      pendingDesktopFocusRestoreRef.current = false;
      if (canRestore) {
        resetDesktopExternalImeState();
        if (isDesktopFocusRestoreEligible()) {
          focusDesktopInputTarget();
          const nowFocused = isDesktopInputFocused();
          stageFocusedRef.current = nowFocused;
          setStageFocused(nowFocused);
        } else {
          stageFocusedRef.current = false;
          setStageFocused(false);
        }
        return;
      }
      if (!isDesktopInputFocused() && stageFocusedRef.current) {
        stageFocusedRef.current = false;
        setStageFocused(false);
      }
    }

    if (wasActive === desktopExternalImeActive) return;
    resetDesktopExternalImeState();
    const wasFocused = stageFocusedRef.current || isDesktopInputFocused();
    if (!wasFocused || !isDesktopFocusRestoreEligible()) {
      if (!isDesktopInputFocused() && stageFocusedRef.current) {
        stageFocusedRef.current = false;
        setStageFocused(false);
      }
      return;
    }
    releaseInputState();
    focusDesktopInputTarget();
    const nowFocused = isDesktopInputFocused();
    stageFocusedRef.current = nowFocused;
    setStageFocused(nowFocused);
  }, [desktopExternalImeActive, isSurfaceVisible, mobileTextOpen, snapshot.inputEnabled, snapshot.state]);

  const onPointerButton = (event: PointerEvent, down: boolean) => {
    lastDesktopPointerTypeRef.current = event.pointerType || 'mouse';
    reconcileBrowserModifiers(event);
    if (down && snapshot.inputEnabled && !keepMobileKeyboardFocus()) {
      if (event.pointerType === 'touch') {
        stageRef.current?.focus({ preventScroll: true });
      } else {
        focusDesktopInputTarget(event.pointerType);
      }
    }
    if (event.pointerType === 'touch') {
      if (down) onTouchDown(event);
      else onTouchEnd(event);
      return;
    }
    // Release before interpreting the changed button. Pointer Events says
    // pointerup should carry the changed button, but compatibility layers have
    // emitted -1 here. Returning first leaves capture stuck on the desktop
    // stage, which suppresses hover hit-testing everywhere else in Blink and
    // WebKit until another interaction happens.
    if (!down) {
      const target = event.currentTarget as HTMLElement;
      try {
        if (target.hasPointerCapture?.(event.pointerId)) {
          target.releasePointerCapture?.(event.pointerId);
        }
      } catch {
        // Pointer capture may already have been released implicitly.
      }
    }
    const startsCommandMiddleDrag = down
      && event.button === 0
      && event.metaKey
      && commandBridge.appleController;
    const continuingCommandMiddleDrag = !down
      && commandMiddleDragPointerRef.current === event.pointerId;
    const eventButton: DesktopPointerButton | null = startsCommandMiddleDrag || continuingCommandMiddleDrag ? 'middle'
      : event.button === 0 ? 'left'
      : event.button === 1 ? 'middle'
        : event.button === 2 ? 'right'
          : event.button === 3 ? 'back'
            : event.button === 4 ? 'forward'
              : null;
    const activePress = down
      ? undefined
      : desktopPointerPressesRef.current.get(event.pointerId);
    const button = activePress?.button ?? eventButton;
    if (!button) {
      if (!down && desktopPointerPressesRef.current.delete(event.pointerId)) {
        lastDesktopClickRef.current = null;
        clientRef.current?.releasePointerButtons();
      }
      return;
    }
    const point = normalizedDesktopPointerPoint(event);
    if (down && !point) return;
    const now = performance.now();
    const clientPoint = { x: event.clientX, y: event.clientY };
    const previous = lastDesktopClickRef.current;
    const snappedDoubleClick = Boolean(down && point && previous
      && previous.button === button
      && now - previous.at <= DESKTOP_DOUBLE_CLICK_MS
      && Math.hypot(
        clientPoint.x - previous.point.x,
        clientPoint.y - previous.point.y,
      ) <= DESKTOP_DOUBLE_CLICK_DISTANCE_PX);
    const sendPoint = activePress?.snappedDoubleClick
      ? activePress.normalized
      : snappedDoubleClick
        ? previous!.normalized
        : point;
    event.preventDefault();
    if (down) {
      (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
      if (startsCommandMiddleDrag) {
        suppressCommandControlForMiddleDrag();
        commandMiddleDragPointerRef.current = event.pointerId;
      }
    }
    // The first click has already completed. Finish the recognized double
    // click as one native down/up batch so SCTP scheduling or a late hover
    // packet cannot split its second half. Its physical pointer-up is then a
    // local lifecycle event only.
    const sent = down && snappedDoubleClick && snapshot.atomicButtonClick
      ? (clientRef.current?.pointerClick(button, sendPoint?.x, sendPoint?.y) ?? false)
      : !down && activePress?.snappedDoubleClick && snapshot.atomicButtonClick
        ? true
        : (clientRef.current?.pointerButton(
            button,
            down,
            sendPoint?.x,
            sendPoint?.y,
          ) ?? false);
    if (down && sent && sendPoint) {
      desktopPointerPressesRef.current.set(event.pointerId, {
        button,
        clientPoint,
        normalized: sendPoint,
        snappedDoubleClick,
      });
      if (snappedDoubleClick) lastDesktopClickRef.current = null;
    }
    if (!down) {
      desktopPointerPressesRef.current.delete(event.pointerId);
      if (sent && activePress) {
        const stayedNearTarget = Math.hypot(
          clientPoint.x - activePress.clientPoint.x,
          clientPoint.y - activePress.clientPoint.y,
        ) <= DESKTOP_DOUBLE_CLICK_DISTANCE_PX;
        lastDesktopClickRef.current = !activePress.snappedDoubleClick && stayedNearTarget
          ? {
              at: now,
              button: activePress.button,
              point: activePress.clientPoint,
              normalized: activePress.normalized,
            }
          : null;
      }
    }
    if (startsCommandMiddleDrag && !sent) commandMiddleDragPointerRef.current = null;
    if (continuingCommandMiddleDrag) commandMiddleDragPointerRef.current = null;
  };

  const onWheel = (event: WheelEvent) => {
    const point = normalizedPoint(event);
    if (!point) return;
    event.preventDefault();
    // Read deltaMode before deltaX/deltaY so browsers never mix units.
    const deltaMode = event.deltaMode;
    const deltaX = normalizeRemoteDesktopWheelDelta(event.deltaX, deltaMode);
    const deltaY = normalizeRemoteDesktopWheelDelta(event.deltaY, deltaMode);
    if (deltaX === 0 && deltaY === 0) return;
    clientRef.current?.wheel(deltaX, deltaY, point.x, point.y);
  };

  const shouldUseNativeRemoteDesktopPaste = (
    authoritativeEvent: {
      code: string;
      key: string;
      ctrlKey: boolean;
      altKey: boolean;
      shiftKey: boolean;
      metaKey: boolean;
    },
  ): boolean => {
    const isAppleNativePaste = isAppleControllerPlatform(readControllerPlatform())
      && authoritativeEvent.metaKey
      && !authoritativeEvent.ctrlKey
      && !authoritativeEvent.shiftKey;
    const pcAppReadText = getPcAppBridge()?.clipboard?.readText;
    const isElectronShell = Boolean(getPcAppBridge()) || isElectronPcApp();
    const hasClipboardRead = typeof pcAppReadText === 'function'
      || typeof navigator.clipboard?.readText === 'function';
    const useAppleNativePaste = isAppleNativePaste && !isElectronShell;
    return !hasClipboardRead || useAppleNativePaste;
  };

  const onKey = (event: KeyboardEvent, down: boolean, fromFallback = false) => {
    if (!fromFallback) {
      if (event.defaultPrevented) return;
      if (down && shouldDeferToStandaloneTabShortcut(event)) return;
    }
    if (!snapshot.inputEnabled) {
      if (shouldCaptureRef.current && isProtectedRemoteDesktopShortcutChord(event)) {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    // The stage owns physical keyboard input while control is active. Without
    // this boundary the same key bubbles into App's document-level keyboard
    // passthrough, which focuses a chat composer and inserts the character a
    // second time (observed consistently in Safari).
    event.stopPropagation();
    const client = clientRef.current;
    const authoritativeEvent = {
      code: event.code,
      key: event.key,
      ctrlKey: event.getModifierState('Control'),
      altKey: event.getModifierState('Alt'),
      shiftKey: event.getModifierState('Shift'),
      metaKey: event.getModifierState('Meta'),
    };
    const mapped = mapRemoteDesktopKeyboardEvent(authoritativeEvent, undefined, targetPlatform);
    if (!client || !mapped) return;
    // A swallowed modifier key-up is common when the browser handles a
    // reserved shortcut. Reconcile every subsequent key against the browser's
    // modifier flags, excluding the transition currently being delivered.
    reconcileBrowserModifiers(event, mapped.code);
    // Keep one physical key press bound to whichever path (clipboard bridge vs
    // remote input) claimed its initial non-repeat keydown so modifier changes
    // during auto-repeat or before keyup cannot double-fire shortcuts or leave
    // an unmatched key stuck down on the remote host.
    if (!down && consumedClipboardKeyCodesRef.current.delete(event.code)) {
      event.preventDefault();
      return;
    }
    if (down && event.repeat && consumedClipboardKeyCodesRef.current.has(event.code)) {
      event.preventDefault();
      return;
    }
    if (!down && nativePasteKeyCodesRef.current.delete(event.code)) {
      return;
    }
    if (down && event.repeat && nativePasteKeyCodesRef.current.has(event.code)) {
      return;
    }
    const keepForwardedRemoteKey = !down
      ? forwardedRemoteKeyCodesRef.current.delete(event.code)
      : event.repeat && forwardedRemoteKeyCodesRef.current.has(event.code);
    if (down && !event.repeat) {
      consumedClipboardKeyCodesRef.current.delete(event.code);
      nativePasteKeyCodesRef.current.delete(event.code);
      translatedKeyCodesRef.current.delete(event.code);
      forwardedRemoteKeyCodesRef.current.delete(event.code);
    }
    if (!keepForwardedRemoteKey) {
      // Copy and paste are answered by the clipboard bridge rather than forwarded
      // blind: the two machines have separate clipboards, so the keystroke alone
      // copies where the operator cannot reach and pastes what they never copied.
      // Copy still reaches the remote — the bridge sends it there to make the
      // selection — so an interrupt in a remote console keeps working.
      const activePasteShortcut = clipboardSyncEnabled
        && isRemoteDesktopActivePasteShortcut(authoritativeEvent);
      const clipboardShortcut = !clipboardSyncEnabled
        ? null
        : activePasteShortcut
          ? REMOTE_DESKTOP_CLIPBOARD_SHORTCUT.PASTE
          : detectRemoteDesktopClipboardShortcut(authoritativeEvent, undefined, targetPlatform);
      if (clipboardShortcut === REMOTE_DESKTOP_CLIPBOARD_SHORTCUT.PASTE
        && shouldUseNativeRemoteDesktopPaste(authoritativeEvent)) {
        // No clipboard read here: leave the key alone so the browser raises its
        // own native paste event instead, which carries the text without going
        // through navigator.clipboard.readText(). Two cases need this, for
        // different reasons:
        //  - Firefox and non-secure contexts: readText() isn't available at all.
        //  - Safari/WebKit (macOS, and especially iOS/iPadOS): it IS available,
        //    but calling it -- even synchronously inside this keydown's own
        //    handler -- makes WebKit show its own "Paste" confirmation callout
        //    every single time, which a real Cmd+V/Ctrl+V never needs. Letting
        //    the OS's own paste gesture reach the browser natively (handled by
        //    onPaste below) avoids that callout entirely.
        // Not forwarding the keystroke to the remote either way keeps it from
        // pasting its own clipboard on top once this one lands.
        if (down) nativePasteKeyCodesRef.current.add(event.code);
        return;
      }
      if (clipboardShortcut) commandChordKeysRef.current += 1;
      if (clipboardShortcut && shouldForwardRemoteDesktopCopyKeystroke(authoritativeEvent, undefined, targetPlatform)) {
        // A PC operator's bare Control+C on Linux: take the selection AND let
        // the keystroke through below -- it interrupts a remote terminal.
        if (down) {
          forwardedCopyShortcutAtRef.current = Date.now();
          void copyRemoteSelection();
        }
      } else if (clipboardShortcut) {
        event.preventDefault();
        if (down) {
          consumedClipboardKeyCodesRef.current.add(event.code);
        } else {
          return;
        }
        if (clipboardShortcut === REMOTE_DESKTOP_CLIPBOARD_SHORTCUT.COPY) {
          forwardedCopyShortcutAtRef.current = Date.now();
          void copyRemoteSelection();
        } else if (clipboardShortcut === REMOTE_DESKTOP_CLIPBOARD_SHORTCUT.CUT) {
          forwardedCutShortcutAtRef.current = Date.now();
          void cutRemoteSelection();
        } else {
          // Some browsers still emit a paste event after a handled keydown.
          // Mark the shortcut before the async clipboard read so onPaste can
          // suppress that duplicate payload while this one-shot paste runs.
          forwardedPasteShortcutAtRef.current = Date.now();
          void pasteLocalClipboard();
        }
        return;
      }
      // Shortcuts the target spells differently (Command+Left is Home on a PC,
      // Home is Command+Left on a Mac, ...) are tapped whole on the remote.
      const translated = down ? translateRemoteDesktopShortcut(authoritativeEvent, undefined, targetPlatform) : null;
      if (translated) {
        commandChordKeysRef.current += 1;
        event.preventDefault();
        translatedKeyCodesRef.current.add(event.code);
        client.tapChords(translated);
        return;
      }
      if (translatedKeyCodesRef.current.delete(event.code) && !down) {
        event.preventDefault();
        return;
      }
    }
    const commandEvent = event.code === 'MetaLeft' || event.code === 'MetaRight';
    if (mapped.usesCommandBridge && commandEvent
      && suppressedCommandCodesRef.current.has(mapped.code)
      && !syntheticCommandControlRef.current) {
      if (!down) suppressedCommandCodesRef.current.delete(mapped.code);
      event.preventDefault();
      return;
    }
    if (mapped.usesCommandBridge && commandEvent) {
      if (down) {
        forwardedCommandCodesRef.current.add(mapped.code);
        commandChordKeysRef.current = 0;
      } else {
        forwardedCommandCodesRef.current.delete(mapped.code);
        noteCommandChordOutcome();
      }
      if (!down && syntheticCommandControlRef.current) {
        releaseSyntheticCommandControl(event.altKey);
      }
    } else if (mapped.usesCommandBridge && authoritativeEvent.metaKey
      && forwardedCommandCodesRef.current.size === 0
      && !syntheticCommandControlRef.current
      && !fallbackSyntheticModifiersRef.current.has(commandBridge.code)) {
      suppressedCommandCodesRef.current.clear();
      syntheticCommandControlRef.current = client.key(
        commandBridge.code,
        commandBridge.key,
        true,
        false,
        { control: commandBridge.translateToControl, alt: authoritativeEvent.altKey },
      );
    } else if (mapped.usesCommandBridge && !authoritativeEvent.metaKey && syntheticCommandControlRef.current) {
      releaseSyntheticCommandControl(authoritativeEvent.altKey);
    }
    const sent = client.key(mapped.code, mapped.key, down, event.repeat, mapped.modifiers);
    if (down && sent) forwardedRemoteKeyCodesRef.current.add(event.code);
    if (sent) client.noteMetaChordKey?.(mapped.code, mapped.key, authoritativeEvent.metaKey);
    if (sent && !commandEvent) commandChordKeysRef.current += 1;
    if (sent) {
      if (clipboardSyncEnabled && down && mapped.code === 'KeyV' && mapped.modifiers.control) {
        forwardedPasteShortcutAtRef.current = Date.now();
      }
      event.preventDefault();
    }
    if (mapped.usesCommandBridge && !commandEvent && !down && authoritativeEvent.metaKey
      && forwardedCommandCodesRef.current.size === 0 && syntheticCommandControlRef.current) {
      releaseSyntheticCommandControl(authoritativeEvent.altKey);
    }
  };
  onKeyRef.current = onKey;

  const releaseCapturedInput = () => {
    releaseInputState();
  };

  const openQuickInput = () => {
    const client = clientRef.current;
    if (!hasQuickInputAuthority(client)) return;
    const current = client.current();
    quickInputBindingRef.current = {
      hostKey,
      inputEpoch: current.inputEpoch,
      client,
    };
    setQuickInputPortalContainer(fullscreenContainerFor(panelRef.current));
    quickInputSentRef.current = false;
    setQuickInputOpen(true);
  };

  const sendQuickInputText = (value: string) => {
    const binding = quickInputBindingRef.current;
    const client = clientRef.current;
    const sent = Boolean(
      value
      && binding
      && hasQuickInputAuthority(client, binding)
      && binding.client.text(value),
    );
    quickInputSentRef.current = sent;
    if (sent) {
      resolvedQuickData.recordHistory(value, remoteDesktopQuickInputHistoryKey(hostKey));
    }
  };

  const closeQuickInput = () => {
    const sent = quickInputSentRef.current;
    quickInputBindingRef.current = null;
    quickInputSentRef.current = false;
    setQuickInputOpen(false);
    setQuickInputPortalContainer(null);
    requestAnimationFrame(() => {
      const context = quickInputContextRef.current;
      if (!context.active || !context.inputActive) return;
      if (sent && hasQuickInputAuthority(clientRef.current)) {
        focusDesktopInputTarget();
      } else {
        quickInputTriggerRef.current?.querySelector<HTMLButtonElement>('button')
          ?.focus({ preventScroll: true });
      }
    });
  };

  const sendPastedText = (text: string): boolean => {
    if (!snapshot.inputEnabled || !text) return false;
    const sent = clientRef.current?.pasteText?.(text) ?? false;
    if (sent) {
      lastLocalPastedRef.current = { text, at: Date.now() };
      invalidatePendingClipboardWrites();
      focusDesktopInputTarget();
    }
    return sent;
  };

  const onStageCopy = (event: ClipboardEvent) => {
    if (!snapshot.inputEnabled || !clipboardSyncEnabled) return;
    commandChordKeysRef.current += 1;
    event.preventDefault();
    if (Date.now() - forwardedCopyShortcutAtRef.current < 750) {
      forwardedCopyShortcutAtRef.current = 0;
      return;
    }
    void copyRemoteSelection();
  };

  const onStageCut = (event: ClipboardEvent) => {
    if (!snapshot.inputEnabled || !clipboardSyncEnabled) return;
    commandChordKeysRef.current += 1;
    event.preventDefault();
    if (Date.now() - forwardedCutShortcutAtRef.current < 750) {
      forwardedCutShortcutAtRef.current = 0;
      return;
    }
    void cutRemoteSelection();
  };

  const onStagePaste = (event: ClipboardEvent) => {
    if (!snapshot.inputEnabled || !clipboardSyncEnabled) return;
    if (Date.now() - forwardedPasteShortcutAtRef.current < 750) {
      forwardedPasteShortcutAtRef.current = 0;
      event.preventDefault();
      return;
    }
    const text = event.clipboardData?.getData('text/plain') ?? '';
    if (sendPastedText(text)) {
      event.preventDefault();
      setClipboardStatus('pasted');
      return;
    }
    const pcAppReadText = getPcAppBridge()?.clipboard?.readText;
    const hasClipboardRead = typeof pcAppReadText === 'function'
      || typeof navigator.clipboard?.readText === 'function';
    if (!text && hasClipboardRead) {
      event.preventDefault();
      void pasteLocalClipboard();
    }
  };
  onStagePasteRef.current = onStagePaste;

  const toggleClipboardSync = () => {
    const next = !clipboardSyncEnabled;
    setClipboardSyncEnabled(next);
    saveRemoteDesktopClipboardSync(next);
    if (!next) invalidatePendingClipboardWrites();
    clientRef.current?.setClipboardSync?.(next);
  };

  const toggleAudio = () => {
    const next = !audioEnabled;
    setStoredAudio({ hostKey, enabled: next, shouldSync: true });
    saveRemoteDesktopAudioEnabledPreference(hostKey, next);
    if (!next) setAudioBlocked(false);
    clientRef.current?.setAudioEnabled?.(next);
    const el = audioRef.current;
    if (el) {
      el.volume = Math.min(1, Math.max(0, audioVolume));
      const shouldMute = !next || remoteVoiceOpen;
      el.muted = shouldMute;
      if (shouldMute) {
        if (!el.paused) el.pause?.();
      } else {
        const stream = snapshot.audioStream ?? (el.srcObject as MediaStream | null) ?? null;
        attemptAudioPlay(el, { deferPreStreamAbort: !stream, stream });
      }
    }
  };

  const retryAudioPlay = () => {
    const el = audioRef.current;
    if (!el || !audioEnabled || remoteVoiceOpen) return;
    el.volume = Math.min(1, Math.max(0, audioVolume));
    el.muted = false;
    const stream = snapshot.audioStream ?? (el.srcObject as MediaStream | null) ?? null;
    attemptAudioPlay(el, { stream });
  };

  const handleAudioVolumeChange = (nextRaw: number) => {
    const clamped = Math.min(1, Math.max(0, Number.isFinite(nextRaw) ? nextRaw : 1));
    setAudioVolume(clamped);
    saveRemoteDesktopAudioVolume(clamped);
    const el = audioRef.current;
    if (el) el.volume = clamped;
  };

  const pasteLocalClipboard = async () => {
    if (!snapshot.inputEnabled) return;
    invalidatePendingClipboardWrites();
    setClipboardStatus('pasting');
    try {
      const pcAppReadText = getPcAppBridge()?.clipboard?.readText;
      let text: string | null | undefined;
      if (typeof pcAppReadText === 'function') {
        try {
          text = await pcAppReadText();
        } catch {
          text = null;
        }
      }
      if (text == null && typeof navigator.clipboard?.readText === 'function') {
        text = await navigator.clipboard.readText();
      }
      if (text == null) {
        setClipboardStatus('failed');
        return;
      }
      if (!text) {
        setClipboardStatus('empty');
        return;
      }
      setClipboardStatus(sendPastedText(text) ? 'pasted' : 'failed');
    } catch {
      setClipboardStatus('failed');
    }
  };

  const copyRemoteSelection = async (): Promise<boolean> => {
    const originatingClient = clientRef.current;
    if (!originatingClient || !snapshot.inputEnabled) return false;
    const originatingHostKey = hostKey;
    const originatingEpoch = originatingClient.current().inputEpoch;
    const originatingClipboardEpoch = clipboardWriteEpochRef.current;
    const isStale = () => {
      if (clientRef.current !== originatingClient) return true;
      if (hostKeyRef.current !== originatingHostKey) return true;
      if (clipboardWriteEpochRef.current !== originatingClipboardEpoch) return true;
      const current = originatingClient.current();
      return !current.inputEnabled
        || current.mode !== REMOTE_DESKTOP_ACCESS_MODE.CONTROL
        || current.inputEpoch !== originatingEpoch;
    };
    setClipboardStatus('copying');
    // Engage the clipboard with the promise, inside the tap. Waiting for the
    // remote machine to answer and only then writing is refused on iOS, where
    // the write is only allowed while the tap still counts. Reject inside the
    // promise when stale so copyToClipboardWhenReady never writes old text or
    // overwrites the local clipboard with an empty string.
    const pending = Promise.resolve(originatingClient.requestRemoteClipboard())
      .then((text) => {
        if (isStale()) throw new Error('clipboard_copy_stale');
        return text ?? '';
      });
    const copied = new Promise<boolean>((resolve) => {
      copyToClipboardWhenReady(pending, () => resolve(true), () => resolve(false));
    });
    try {
      const text = await pending;
      if (isStale()) {
        await copied;
        return false;
      }
      if (!text) {
        await copied;
        if (!isStale()) setClipboardStatus('empty');
        return false;
      }
      const ok = await copied;
      if (isStale()) return false;
      setClipboardStatus(ok ? 'copied' : 'failed');
      return ok;
    } catch {
      await copied;
      if (!isStale()) setClipboardStatus('failed');
      return false;
    }
  };

  // The selection leaves the remote only once it is safely in the local
  // clipboard: the Windows and Mac workers copy by pressing their own copy
  // shortcut, which finds nothing left to copy after a cut.
  const cutRemoteSelection = async () => {
    const originatingClient = clientRef.current;
    if (!originatingClient || !snapshot.inputEnabled) return;
    const originatingEpoch = originatingClient.current().inputEpoch;
    const originatingClipboardEpoch = clipboardWriteEpochRef.current;
    const copied = await copyRemoteSelection();
    if (!copied) return;
    if (clientRef.current !== originatingClient) return;
    if (clipboardWriteEpochRef.current !== originatingClipboardEpoch) return;
    const current = originatingClient.current();
    if (
      !current.inputEnabled
      || current.mode !== REMOTE_DESKTOP_ACCESS_MODE.CONTROL
      || current.inputEpoch !== originatingEpoch
    ) {
      return;
    }
    originatingClient.tapChords([remoteDesktopMobileShortcutKeys('cut', targetPlatform)]);
  };

  const stopAndClose = () => {
    clientRef.current?.stop(REMOTE_DESKTOP_STOP_ORIGIN.USER_CLOSE);
    onClose();
  };


  const updateTransfer = (id: string, patch: Partial<RemoteDesktopTransferRow>) => {
    setTransfers((current) => current.map((row) => (
      row.id === id ? { ...row, ...patch } : row
    )));
  };

  /**
   * Turn the percentage the upload reports into a rate. Only a file whose size
   * is known can produce one; a fetch reports progress without a size and
   * simply shows none rather than an invented number.
   */
  const updateTransferProgress = (id: string, progress: number) => {
    setTransfers((current) => current.map((row) => {
      if (row.id !== id) return row;
      const now = Date.now();
      if (!row.sizeBytes) return { ...row, progress };
      const bytes = row.sizeBytes * (progress / 100);
      const elapsed = now - (row.sampledAt ?? now);
      if (elapsed < 250) return { ...row, progress };
      const delta = bytes - (row.sampledBytes ?? 0);
      const instant = delta > 0 ? (delta * 1000) / elapsed : 0;
      // Smoothed so the figure is readable instead of twitching every tick.
      const smoothed = row.bytesPerSecond
        ? row.bytesPerSecond * 0.6 + instant * 0.4
        : instant;
      return {
        ...row,
        progress,
        bytesPerSecond: smoothed,
        sampledAt: now,
        sampledBytes: bytes,
      };
    }));
  };

  const updateDownloadTransferProgress = (id: string, loadedBytes: number, totalBytes: number | null) => {
    setTransfers((current) => current.map((row) => {
      if (row.id !== id) return row;
      const now = Date.now();
      const progress = totalBytes && totalBytes > 0
        ? Math.min(99, Math.round((loadedBytes / totalBytes) * 100))
        : row.progress;
      const elapsed = now - (row.sampledAt ?? now);
      const delta = loadedBytes - (row.sampledBytes ?? 0);
      const instant = elapsed >= 250 && delta > 0 ? (delta * 1000) / elapsed : 0;
      return {
        ...row,
        progress,
        ...(totalBytes && totalBytes > 0 ? { sizeBytes: totalBytes } : {}),
        ...(instant > 0 ? {
          bytesPerSecond: row.bytesPerSecond ? row.bytesPerSecond * 0.6 + instant * 0.4 : instant,
          sampledAt: now,
          sampledBytes: loadedBytes,
        } : {}),
      };
    }));
  };

  const sendFile = async (file: File) => {
    const initiatedAccountUserId = machine.accountUserId?.trim() || null;
    const transferWs = doesWsMatchRemoteDesktopHost(ws, machine.serverId, initiatedAccountUserId, null) ? ws : null;
    const id = crypto.randomUUID();
    const controller = new AbortController();
    transferControllersRef.current.set(id, controller);
    setTransfers((current) => [...current, {
      id,
      name: file.name || 'file',
      direction: 'send',
      sourcePath: file.name || 'file',
      destinationPath: destinationDirectory || t('remote_desktop.compatible_upload_location'),
      progress: 0,
      transport: FILE_UPLOAD_TRANSPORT_MODE.CONNECTING,
      status: 'transferring',
      sizeBytes: file.size,
      sampledAt: Date.now(),
      sampledBytes: 0,
    }]);
    setTransferError(null);
    try {
      await uploadFileWithDirectFallback({
        ws: transferWs,
        serverId: machine.serverId,
        accountUserId: initiatedAccountUserId,
        file,
        ...(supportsDirectoryTransfer && destinationDirectory ? { destinationDirectory } : {}),
        signal: controller.signal,
        onProgress: (progress) => updateTransferProgress(id, progress),
        onMode: (transport) => updateTransfer(id, { transport }),
      });
      updateTransfer(id, { progress: 100, status: 'done', bytesPerSecond: undefined });
    } catch (error) {
      if (isFileUploadCanceled(error)) {
        updateTransfer(id, { status: 'canceled' });
        return;
      }
      updateTransfer(id, { status: 'error' });
      setTransferError(
        isHttpFileRelayDisabledError(error)
          ? t('upload.http_file_relay_disabled')
          : t('remote_desktop.file_transfer_failed'),
      );
    } finally {
      transferControllersRef.current.delete(id);
    }
  };

  const sendFiles = async (files: readonly File[]) => {
    for (const file of files) {
      await sendFile(file);
    }
  };

  const stageLocalFiles = (files: readonly File[]) => {
    setSelectedLocalFiles((current) => {
      const next = [...current];
      const known = new Set(current.map((file) => `${file.name}:${file.size}:${file.lastModified}`));
      for (const file of files) {
        const key = `${file.name}:${file.size}:${file.lastModified}`;
        if (known.has(key)) continue;
        known.add(key);
        next.push(file);
      }
      return next;
    });
  };

  const sendSelectedFiles = () => {
    if (selectedLocalFiles.length === 0) return;
    const files = selectedLocalFiles;
    setSelectedLocalFiles([]);
    void sendFiles(files);
  };

  const openMobileKeyboard = () => {
    if (!snapshot.inputEnabled) return;
    const stage = stageRef.current;
    if (stage && stage.clientWidth > 0 && stage.clientHeight > 0) {
      setKeyboardFitSize({ width: stage.clientWidth, height: stage.clientHeight });
    }
    setMobileToolbarExpanded(false);
    setMobileKeyboardTab('keys');
    setMobileTextOpen(true);
  };

  // Re-measure whenever the panel is open: the OS keyboard can come and go
  // (switching tabs, or the textarea losing/regaining focus) without the
  // panel itself closing.
  //
  // What matters is how far the panel's own container reaches below the part
  // of the page the person can actually see, not how the window happens to
  // report its height. iOS and Android leave the layout viewport alone and
  // shrink only the visual one, while some webviews resize both -- measuring
  // the container against the visual viewport's bottom edge is right in every
  // case, and comes out as 0 when the page already resized itself.
  useEffect(() => {
    if (!mobileTextOpen) setKeyboardFitSize(null);
  }, [mobileTextOpen]);

  useEffect(() => {
    if (!mobileTextOpen || typeof window === 'undefined' || !window.visualViewport) return;
    const viewport = window.visualViewport;
    const recompute = () => {
      const parentEl = panelRef.current?.parentElement;
      const metrics = resolveCssZoomMetrics(document, window, parentEl ?? stageRef.current);
      const rect = parentEl?.getBoundingClientRect();
      // No laid-out container to measure (or nothing rendered yet): fall back
      // to the window, which is what an unmeasurable panel fills anyway.
      const bottomEdge = rect && rect.height > 0 ? rect.bottom * metrics.clientPerRect : window.innerHeight;
      const keyboardViewportPx = Math.max(0, bottomEdge - (viewport.height + viewport.offsetTop));
      const keyboard = Math.round(keyboardViewportPx / metrics.cssZoom);
      // Clear iOS's form accessory bar too, or it covers the keyboard tabs.
      setMobileKeyboardViewportInset(keyboard > 0
        ? keyboard + remoteDesktopKeyboardAccessoryInset(navigator.userAgent, navigator.maxTouchPoints ?? 0)
        : 0);
    };
    recompute();
    viewport.addEventListener('resize', recompute);
    viewport.addEventListener('scroll', recompute);
    window.addEventListener('resize', recompute);
    return () => {
      viewport.removeEventListener('resize', recompute);
      viewport.removeEventListener('scroll', recompute);
      window.removeEventListener('resize', recompute);
      setMobileKeyboardViewportInset(0);
    };
  }, [mobileTextOpen]);

  const onMobileKeyboardOpenChangeRef = useRef(onMobileKeyboardOpenChange);
  onMobileKeyboardOpenChangeRef.current = onMobileKeyboardOpenChange;
  const mobileKeyboardOpen = mobileTextOpen || mobileKeyboardViewportInset > 0;
  useEffect(() => {
    onMobileKeyboardOpenChangeRef.current?.(mobileKeyboardOpen);
  }, [mobileKeyboardOpen]);
  useEffect(() => () => {
    onMobileKeyboardOpenChangeRef.current?.(false);
  }, []);

  const commitHeldModifiers = (next: readonly HeldMobileModifier[]) => {
    heldModifiersRef.current = next;
    setHeldModifiers(next);
  };

  const releaseAllHeldModifiers = () => {
    const current = heldModifiersRef.current;
    if (current.length === 0) return;
    releaseHeldMobileModifiers(current, current, (code, keyName, down, modifiers) => {
      clientRef.current?.key(code, keyName, down, false, modifiers);
    });
    commitHeldModifiers([]);
  };

  const releaseOneShotModifiers = () => {
    const current = heldModifiersRef.current;
    const oneshots = current.filter((k) => k.mode === 'oneshot');
    if (oneshots.length === 0) return;
    releaseHeldMobileModifiers(oneshots, current, (code, keyName, down, modifiers) => {
      clientRef.current?.key(code, keyName, down, false, modifiers);
    });
    commitHeldModifiers(current.filter((k) => k.mode === 'locked'));
  };

  const closeMobileKeyboard = () => {
    releaseAllHeldModifiers();
    setMobileKeyboardTab('keys');
    setMobileToolbarExpanded(false);
    setMobileTextOpen(false);
  };

  /** Send one non-modifier key tap (or D-pad arrow / shifted glyph) using currently held modifiers. */
  const sendComputerKeyboardKey = (
    spec: RemoteDesktopComputerKeySpec,
    currentHeld: readonly HeldMobileModifier[],
    capitals: boolean,
  ) => {
    const client = clientRef.current;
    if (!client || !snapshot.inputEnabled) return;
    const chord = remoteDesktopComputerKeyChord(spec, capitals);
    if (currentHeld.length > 0) {
      const flags = modifierFlagsForKeys(currentHeld);
      if (chord.length === 2) {
        const [shift, target] = chord;
        const shifted = { ...flags, shift: true };
        const shiftHeld = currentHeld.some((k) => k.code === 'ShiftLeft' || k.code === 'ShiftRight');
        if (shiftHeld) {
          client.key(target!.code, target!.key, true, false, shifted);
          client.key(target!.code, target!.key, false, false, shifted);
        } else {
          client.key(shift!.code, shift!.key, true, false, shifted);
          client.key(target!.code, target!.key, true, false, shifted);
          client.key(target!.code, target!.key, false, false, shifted);
          client.key(shift!.code, shift!.key, false, false, flags);
        }
      } else {
        client.key(spec.code, spec.key, true, false, flags);
        client.key(spec.code, spec.key, false, false, flags);
      }
      return;
    }
    sendRemoteDesktopChord(
      chord,
      (code, keyName, down, repeat, modifiers) => client.key(code, keyName, down, repeat, modifiers),
      () => client.releaseAll(),
    );
  };

  const submitMobileText = (value: string) => {
    if (!value || !snapshot.inputEnabled) return;
    const input = mobileTextInputRef.current;
    // The textarea is cleared unconditionally, not only when client.text()
    // reports success. It used to be gated on that success -- an uncontrolled
    // <textarea> whose value survives a failed send (data channel
    // momentarily not open, a protocol_error fail(), or any other transient
    // client.text() false) keeps re-submitting the SAME stale value on every
    // later keystroke (onInput reads the accumulated DOM value, not just what
    // was newly typed), and if every resend keeps failing the same way,
    // typing never reaches the remote session again for the rest of the
    // session -- indistinguishable from a full input freeze, recoverable
    // only by reconnecting. There is no retry queue for a dropped composed
    // string either way; not clearing on failure does not preserve it for a
    // retry, it only poisons every subsequent attempt.
    clientRef.current?.text(value);
    if (input) {
      input.value = '';
      if (document.activeElement !== input) {
        input.focus({ preventScroll: true });
      }
    }
  };

  const sendMobileShortcut = (keys: readonly { code: string; key: string }[]) => {
    const client = clientRef.current;
    if (!client || !snapshot.inputEnabled) return;
    sendRemoteDesktopChord(
      keys,
      (code, key, down, repeat, modifiers) => client.key(code, key, down, repeat, modifiers),
      () => client.releaseAll(),
    );
    mobileInputFocusCancelRef.current?.();
    mobileInputFocusCancelRef.current = focusRemoteDesktopMobileInput(mobileTextInputRef.current);
  };

  /**
   * Same as `submitMobileText`, but first extracts a trailing Enter -- see
   * `splitRemoteDesktopMobileTextEnter`'s own doc comment for the full
   * reasoning. Every mobile-IME commit path (composition end, plain
   * non-composing input) must go through this instead of calling
   * `submitMobileText` directly, or Return silently stops reaching the
   * remote target again exactly as before this fix.
   */
  const submitMobileTextAndEnter = (value: string) => {
    const { text, enter } = splitRemoteDesktopMobileTextEnter(value);
    if (text) submitMobileText(text);
    if (enter) {
      sendMobileShortcut([{ code: 'Enter', key: 'Enter' }]);
      // `submitMobileText` above only clears the field on its own successful
      // send, which never runs at all when `text` is empty (Enter with
      // nothing ahead of it) -- left alone, the DOM value would still hold
      // the very "\n" this function exists to strip out.
      const input = mobileTextInputRef.current;
      if (input) input.value = '';
    }
  };

  const voiceAvailable = VoiceInput.isAvailable();
  const submitMobileTextAndEnterRef = useRef(submitMobileTextAndEnter);
  submitMobileTextAndEnterRef.current = submitMobileTextAndEnter;
  const voiceSendFrameRef = useRef<number | null>(null);
  const wasRemoteVoiceOpenRef = useRef(false);

  useEffect(() => {
    const wasOpen = wasRemoteVoiceOpenRef.current;
    wasRemoteVoiceOpenRef.current = remoteVoiceOpen;
    if (wasOpen && !remoteVoiceOpen) {
      const video = videoRef.current;
      if (video && video.srcObject && video.paused) {
        try { void Promise.resolve(video.play()).catch(() => {}); } catch { /* best effort */ }
      }
    }
  }, [remoteVoiceOpen]);

  useEffect(() => {
    if (!mobileTextOpen || !snapshot.inputEnabled) {
      mobileInputFocusCancelRef.current?.();
      mobileInputFocusCancelRef.current = null;
      if (voiceSendFrameRef.current !== null) {
        cancelAnimationFrame(voiceSendFrameRef.current);
        voiceSendFrameRef.current = null;
      }
      setRemoteVoiceOpen(false);
    }
  }, [mobileTextOpen, snapshot.inputEnabled]);

  useEffect(() => () => {
    if (voiceSendFrameRef.current !== null) {
      cancelAnimationFrame(voiceSendFrameRef.current);
      voiceSendFrameRef.current = null;
    }
  }, []);

  const fetchFile = async (requestedPath: string) => {
    const path = requestedPath.trim();
    if (!path) return;
    // Capture initiation-time ownership before awaiting the destination picker so deferred
    // file-handle creation keeps the initiating machine owner, while still re-evaluating
    // unannotated primary targets at send time if multi-account routing activates mid-flight.
    const initiatedAccountUserId = machine.accountUserId;
    const companionAccountUserId = initiatedAccountUserId?.trim() || null;
    const initiatedAccountScope = resolveExplicitTargetAccountScope(
      initiatedAccountUserId,
      Boolean(machine.accountBadge),
    );
    const transferWs = doesWsMatchRemoteDesktopHost(ws, machine.serverId, initiatedAccountUserId, null) ? ws : null;
    if (companionAccountUserId && !transferWs) {
      // Companion HTTP/R2 download endpoints cannot express a companion accountUserId;
      // fail closed instead of downloading with primary account credentials.
      setTransferError(t('remote_desktop.file_transfer_failed'));
      return;
    }
    let destination: DirectPreviewDownloadDestination | null = null;
    if (transferWs) {
      try {
        destination = await selectPreviewDownloadDestination(path.split(/[/\\]/).pop() || undefined);
      } catch (error) {
        if (isFileUploadCanceled(error)) return;
        setTransferError(t('remote_desktop.file_transfer_failed'));
        return;
      }
    }
    const id = crypto.randomUUID();
    const controller = new AbortController();
    transferControllersRef.current.set(id, controller);
    setTransfers((current) => [...current, {
      id,
      name: path.split(/[/\\]/).pop() || path,
      direction: 'fetch',
      sourcePath: path,
      destinationPath: t('remote_desktop.browser_downloads'),
      progress: 0,
      transport: FILE_DOWNLOAD_TRANSPORT_MODE.CONNECTING,
      status: 'transferring',
      sampledAt: Date.now(),
      sampledBytes: 0,
    }]);
    setTransferError(null);
    let handedOffToBrowser = false;
    try {
      const fetchAccountScope = resolveExplicitTargetAccountScope(
        initiatedAccountUserId,
        initiatedAccountScope !== undefined,
      );
      const attachment = fetchAccountScope
        ? await createMachineFileHandle(machine.serverId, path, controller.signal, fetchAccountScope)
        : await createMachineFileHandle(machine.serverId, path, controller.signal);
      if (transferWs) {
        await downloadPreviewWithDirectFallback({
          ws: transferWs,
          serverId: machine.serverId,
          accountUserId: companionAccountUserId,
          previewHandle: attachment.id,
          suggestedName: path.split(/[/\\]/).pop() || undefined,
          destination,
          ...(companionAccountUserId ? {} : {
            httpFallback: () => downloadAttachment(machine.serverId, attachment.id, undefined, controller.signal, { skipR2Fallback: true }),
          }),
          signal: controller.signal,
          onMode: (transport) => {
            if (transport === FILE_DOWNLOAD_TRANSPORT_MODE.BROWSER) handedOffToBrowser = true;
            updateTransfer(id, { transport });
          },
          onProgress: ({ loadedBytes, totalBytes }) => updateDownloadTransferProgress(id, loadedBytes, totalBytes),
        });
      } else {
        handedOffToBrowser = true;
        updateTransfer(id, { transport: FILE_DOWNLOAD_TRANSPORT_MODE.BROWSER });
        await downloadAttachment(machine.serverId, attachment.id, undefined, controller.signal);
      }
      const savedFile = handedOffToBrowser ? null : savedDownloadFileHandle(destination?.handle);
      // Recorded before the status flips so the finished row renders its buttons.
      if (savedFile) savedFetchFilesRef.current.set(id, savedFile);
      updateTransfer(id, { progress: 100, status: 'done' });
    } catch (error) {
      if (isFileUploadCanceled(error)) {
        updateTransfer(id, { status: 'canceled' });
        return;
      }
      updateTransfer(id, { status: 'error' });
      setTransferError(
        isHttpFileRelayDisabledError(error)
          ? t('upload.http_file_relay_disabled')
          : t('remote_desktop.file_transfer_failed'),
      );
    } finally {
      transferControllersRef.current.delete(id);
    }
  };

  const cancelTransfer = (id: string) => {
    transferControllersRef.current.get(id)?.abort();
  };

  const hasFinishedTransfers = transfers.some((transfer) => transfer.status !== 'transferring');
  const activeTransferCount = transfers.filter((transfer) => transfer.status === 'transferring').length;
  const clearCompletedTransfers = () => {
    setTransfers((current) => {
      for (const transfer of current) {
        if (transfer.status !== 'transferring') savedFetchFilesRef.current.delete(transfer.id);
      }
      return current.filter((transfer) => transfer.status === 'transferring');
    });
  };

  const renderRemoteBrowserContent = () => {
    if (supportsDirectoryTransfer) {
      return (
        <FileBrowser
          ws={machineDirectoryAdapter.asWsClient()}
          mode="file-single"
          layout="panel"
          initialPath={FILE_TRANSFER_DIRECTORY_PATH.WINDOWS_DRIVES}
          serverId={machine.serverId}
          readOnly
          hideFooter
          hideBreadcrumbConfirm
          quickAccess
          listView
          directoryQuery={supportsDirectoryQuery}
          onCurrentPathChange={handleRemotePathChange}
          onSelectedPathChange={handleRemoteSelectionChange}
          onPreviewFile={() => {}}
          onConfirm={(paths) => setSelectedRemoteFile(paths[0] ?? '')}
        />
      );
    }
    if (supportsPathHandleTransfer) {
      return (
        <label class="remote-desktop-legacy-fetch">
          <span>{t('remote_desktop.fetch_path')}</span>
          <input
            value={legacyFetchPath}
            onInput={(event) => setLegacyFetchPath((event.currentTarget as HTMLInputElement).value)}
            placeholder={t('remote_desktop.fetch_path')}
            aria-label={t('remote_desktop.fetch_path')}
            autoComplete="off"
            spellcheck={false}
          />
          <small>{t('remote_desktop.file_destination_upgrade_hint')}</small>
        </label>
      );
    }
    return (
      <div class="remote-desktop-file-empty is-compatibility">
        <strong>{t('remote_desktop.file_destination_upgrade_hint')}</strong>
      </div>
    );
  };

  const renderTransferList = () => (
    <div class="remote-desktop-transfer-list" aria-live="polite">
      {transfers.length === 0 ? (
        <div class="remote-desktop-transfer-empty">{t('remote_desktop.no_transfer_tasks')}</div>
      ) : transfers.map((transfer) => (
        <div class="remote-desktop-transfer-row" key={transfer.id}>
          <span class="remote-desktop-transfer-name">{transfer.name}</span>
          <span class={`remote-desktop-transfer-direction is-${transfer.direction}`}>
            {t(`remote_desktop.transfer_direction_${transfer.direction}`)}
          </span>
          <span>{t(`upload.transport.${transfer.transport}`)}</span>
          <progress
            value={transfer.progress}
            max={100}
            aria-label={t('remote_desktop.transfer_progress', { progress: transfer.progress })}
          />
          <span class="remote-desktop-transfer-meta">
            {transfer.progress}%
            {transfer.status === 'transferring' && transfer.bytesPerSecond
              ? ` · ${formatByteRate(transfer.bytesPerSecond)}`
              : ''}
            {transfer.sizeBytes ? ` · ${formatByteSize(transfer.sizeBytes)}` : ''}
          </span>
          <span class="remote-desktop-transfer-paths" title={`${transfer.sourcePath} → ${transfer.destinationPath}`}>
            {transfer.sourcePath} → {transfer.destinationPath}
          </span>
          <span>{t(`remote_desktop.transfer_status_${transfer.status}`)}</span>
          {transfer.status === 'transferring' && (
            <button
              type="button"
              aria-label={t('remote_desktop.cancel_transfer', { name: transfer.name })}
              onClick={() => cancelTransfer(transfer.id)}
            >{t('upload.cancel')}</button>
          )}
          {transfer.direction === 'fetch' && transfer.status === 'done'
            && savedFetchFilesRef.current.has(transfer.id) && canRevealSavedDownload() && (
            <button
              type="button"
              title={t('downloads.open_folder_hint')}
              onClick={() => {
                const savedFile = savedFetchFilesRef.current.get(transfer.id);
                if (savedFile) revealSavedDownload(savedFile);
              }}
            >{t('downloads.open_folder')}</button>
          )}
        </div>
      ))}
    </div>
  );

  const connected = snapshot.state === REMOTE_DESKTOP_STATE.DIRECT
    || snapshot.state === REMOTE_DESKTOP_STATE.RELAYED;
  const currentStreamPresented = Boolean(snapshot.stream
    && mediaPresented
    && videoRef.current?.srcObject === snapshot.stream);
  const activeConnectionStep = activeRemoteDesktopConnectionStep(snapshot, currentStreamPresented);
  const controllerCount = snapshot.controllerCount ?? (
    snapshot.mode === REMOTE_DESKTOP_ACCESS_MODE.CONTROL ? 1 : 0
  );
  const viewerCount = Math.max(0, (snapshot.viewerCount ?? 1) - controllerCount);
  const showMacSpaceSwitcher = targetPlatform === 'macos'
    && currentStreamPresented
    && !mediaRecovering
    && snapshot.inputEnabled;
  const handleSwitchMacSpace = (direction: RemoteDesktopMacosSpaceDirection) => {
    const client = clientRef.current;
    if (!client || !snapshot.inputEnabled) return;
    client.tapChords([remoteDesktopMacosSpaceSwitchChord(direction)]);
  };

  const panelBody = (
      <div
        ref={panelRef}
        class={`remote-desktop-panel${snapshot.route === 'direct' ? ' is-direct' : ''}${standalone ? ' is-standalone' : ''}${effectiveMenuBarHidden ? ' is-menubar-hidden' : ''}`}
        role={embedded ? 'tabpanel' : 'dialog'}
        aria-modal="false"
        aria-label={t('remote_desktop.title', { machine: machine.displayName })}
        hidden={embedded && !active}
        aria-hidden={embedded && !isSurfaceVisible ? 'true' : undefined}
        inert={(embedded && !isSurfaceVisible) || undefined}
        // Nothing rendered by the remote-desktop chrome is native document
        // content. Keep WebKit/Chromium from turning a held finger into a
        // selection, image drag, or Copy/Translate context menu. Custom
        // display-tab and remote-input gestures stop propagation before this
        // boundary and therefore keep their own behavior.
        onContextMenu={(event) => event.preventDefault()}
        onDragStart={(event) => event.preventDefault()}
        onPointerDownCapture={(event) => {
          if (!(event.target as Element | null)?.closest?.('.live-control-dock, .live-control-trigger-btn, .live-control-modal-backdrop')) {
            liveControlSessionHub.preemptTarget(panelHostKey);
          }
          if (pasteButtonRef.current?.contains(event.target as Node)) return;
          flushPendingRemoteClipboardWrite();
        }}
        onKeyDownCapture={(event) => {
          if (!(event.target as Element | null)?.closest?.('.live-control-dock, .live-control-trigger-btn, .live-control-modal-backdrop')) {
            liveControlSessionHub.preemptTarget(panelHostKey);
          }
          if (remoteDesktopModifierKind(event.code) !== null) return;
          const authoritativeEvent = {
            code: event.code,
            key: event.key,
            ctrlKey: typeof event.getModifierState === 'function' ? event.getModifierState('Control') : event.ctrlKey,
            altKey: typeof event.getModifierState === 'function' ? event.getModifierState('Alt') : event.altKey,
            shiftKey: typeof event.getModifierState === 'function' ? event.getModifierState('Shift') : event.shiftKey,
            metaKey: typeof event.getModifierState === 'function' ? event.getModifierState('Meta') : event.metaKey,
          };
          if (clipboardSyncEnabled && isRemoteDesktopActivePasteShortcut(authoritativeEvent)) return;
          flushPendingRemoteClipboardWrite();
        }}
        // The phone's keyboard overlays the page rather than resizing it
        // (iOS): end the panel at the keyboard's top edge, so the remote
        // screen is pushed up above it -- re-fitted into what stays visible --
        // instead of being covered.
        // `max-height` as well as `height`: inside the remote-desktop workspace
        // the panel is a `flex: 1` item, whose height is decided by the flex
        // algorithm and ignores `height` -- only a max-height clamps it.
        style={mobileKeyboardViewportInset > 0
          ? {
            height: `calc(100% - ${mobileKeyboardViewportInset}px)`,
            maxHeight: `calc(100% - ${mobileKeyboardViewportInset}px)`,
          }
          : undefined}
      >
        <div
          class={`remote-desktop-toolbar-shell${mobileTextOpen ? ' is-keyboard-open' : ''}${mobileToolbarExpanded ? ' is-toolbar-expanded' : ''}${toolsTrayOpen ? ' is-tools-open' : ''}`}
          hidden={effectiveMenuBarHidden}
        >
          {mobileTextOpen && (
            <button
              type="button"
              class="remote-desktop-toolbar-toggle"
              aria-label={t(mobileToolbarExpanded
                ? 'remote_desktop.collapse_toolbar'
                : 'remote_desktop.expand_toolbar')}
              aria-controls={`remote-desktop-toolbar-${machine.serverId}`}
              aria-expanded={mobileToolbarExpanded}
              onClick={() => {
                setToolsTrayOpen(false);
                setMobileToolbarExpanded((expanded) => !expanded);
              }}
            ><span aria-hidden="true">{mobileToolbarExpanded ? '⌃' : '⌄'}</span></button>
          )}
        <div
          id={`remote-desktop-toolbar-${machine.serverId}`}
          class="remote-desktop-toolbar"
          hidden={mobileTextOpen && !mobileToolbarExpanded}
        >
          <div class="remote-desktop-toolbar-primary">
          <div class="remote-desktop-display-tabs" role="tablist" aria-label={t('remote_desktop.displays')}>
            {snapshot.displays.map((display) => (
              <button
                key={display.id}
                type="button"
                role="tab"
                aria-selected={display.id === snapshot.selectedDisplayId}
                aria-haspopup="menu"
                title={`${display.label}\n${t('remote_desktop.resolution_hint')}`}
                disabled={!display.available}
                onClick={() => {
                  if (suppressDisplayTabClickRef.current) {
                    suppressDisplayTabClickRef.current = false;
                    if (suppressDisplayTabClickTimerRef.current) {
                      clearTimeout(suppressDisplayTabClickTimerRef.current);
                      suppressDisplayTabClickTimerRef.current = null;
                    }
                    return;
                  }
                  clientRef.current?.selectDisplay(display.id);
                }}
                onKeyDown={(event) => {
                  if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return;
                  event.preventDefault();
                  event.stopPropagation();
                  openDisplayModeMenu(display.id, event.currentTarget);
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  openDisplayModeMenu(display.id, event.currentTarget, event.clientX, event.clientY);
                }}
                onPointerDown={(event) => beginDisplayTabLongPress(event, display.id)}
                onPointerMove={moveDisplayTabLongPress}
                onPointerUp={(event) => clearDisplayTabLongPress(event.pointerId)}
                onPointerCancel={(event) => clearDisplayTabLongPress(event.pointerId)}
              >
                {remoteDesktopDisplayName(t, snapshot.displays, display)}
              </button>
            ))}
          </div>
          {!mobileDevice && showMacSpaceSwitcher && (
            <RemoteDesktopMacSpaceSwitcher
              placement={REMOTE_DESKTOP_MACOS_SPACE_SWITCHER_PLACEMENT.TOOLBAR}
              inputEnabled={snapshot.inputEnabled}
              onSwitchSpace={handleSwitchMacSpace}
            />
          )}
          <div class="remote-desktop-mode-switch" role="group" aria-label={t('remote_desktop.mode_label')}>
            <button
              type="button"
              aria-pressed={snapshot.mode === REMOTE_DESKTOP_ACCESS_MODE.VIEW}
              onClick={() => setMode(REMOTE_DESKTOP_ACCESS_MODE.VIEW)}
            >{t('remote_desktop.view_mode')}</button>
            <button
              type="button"
              aria-pressed={snapshot.mode === REMOTE_DESKTOP_ACCESS_MODE.CONTROL}
              disabled={!connected}
              onClick={() => setMode(REMOTE_DESKTOP_ACCESS_MODE.CONTROL)}
            >{t('remote_desktop.control_mode')}</button>
          </div>
          <div class="remote-desktop-quality-switch" ref={qualityCustomRef}>
            <button
              ref={qualityTriggerRef}
              type="button"
              class={`remote-desktop-quality-trigger${relayCapped ? ' is-relay-capped' : ''}`}
              aria-haspopup="dialog"
              aria-expanded={qualityCustomOpen}
              aria-label={`${t('remote_desktop.quality_label')}: ${t(`remote_desktop.quality_short_${qualityChoice.mode}`)}`}
              disabled={snapshot.qualityPreferenceSupported === false}
              title={snapshot.qualityPreferenceSupported === false
                ? t('remote_desktop.quality_unsupported')
                : relayCapped ? relayCapText : t('remote_desktop.quality_label')}
              onClick={() => {
                setToolsTrayOpen(false);
                setQualityCustomOpen((open) => !open);
              }}
            >
              <span>{t(`remote_desktop.quality_short_${qualityChoice.mode}`)}</span>
              <span class="remote-desktop-quality-caret" aria-hidden="true">▾</span>
            </button>
            {qualityCustomOpen && qualityPopoverPosition && createPortal((
              <div
                ref={qualityPopoverRef}
                class={`remote-desktop-quality-popover ${REMOTE_DESKTOP_POINTER_OVERLAY_CLASS}`}
                role="dialog"
                aria-label={t('remote_desktop.quality_label')}
                style={qualityPopoverPosition}
              >
                <div class="remote-desktop-quality-popover-title">{t('remote_desktop.quality_label')}</div>
                <div class="remote-desktop-quality-modes" role="radiogroup" aria-label={t('remote_desktop.quality_label')}>
                  {QUALITY_MODES.map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      role="radio"
                      aria-checked={qualityChoice.mode === mode}
                      class="remote-desktop-quality-mode"
                      onClick={() => {
                        updateQualityChoice({ ...qualityChoice, mode });
                        // A preset is a one-tap choice; custom stays open to tune.
                        if (mode !== REMOTE_DESKTOP_QUALITY_MODE.CUSTOM) setQualityCustomOpen(false);
                      }}
                    >
                      <span class="remote-desktop-quality-mode-name">{t(`remote_desktop.quality_short_${mode}`)}</span>
                      <span class="remote-desktop-quality-mode-hint">{t(`remote_desktop.quality_hint_${mode}`)}</span>
                    </button>
                  ))}
                </div>
                {qualityChoice.mode === REMOTE_DESKTOP_QUALITY_MODE.CUSTOM && (
                  <div class="remote-desktop-quality-custom">
                    <label>
                      <span>{t('remote_desktop.quality_resolution')}</span>
                      <select
                        value={String(qualityChoice.custom.maxHeight)}
                        onChange={(event) => updateCustomQuality({
                          maxHeight: Number((event.target as HTMLSelectElement).value) as RemoteDesktopQualityPreference['maxHeight'],
                        })}
                      >
                        {REMOTE_DESKTOP_QUALITY_MAX_HEIGHTS.filter((height) => (
                          height === 0 || height >= REMOTE_DESKTOP_QUALITY_MIN_HEIGHT
                        )).map((height) => (
                          <option key={height} value={String(height)}>
                            {height === 0
                              ? t('remote_desktop.quality_resolution_native')
                              : height === 2160 ? t('remote_desktop.quality_resolution_4k') : `${height}p`}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      <span>{t('remote_desktop.quality_fps')}</span>
                      <select
                        value={String(qualityChoice.custom.maxFps)}
                        onChange={(event) => updateCustomQuality({
                          maxFps: Number((event.target as HTMLSelectElement).value) as RemoteDesktopQualityPreference['maxFps'],
                        })}
                      >
                        {REMOTE_DESKTOP_QUALITY_MAX_FPS.map((fps) => (
                          <option key={fps} value={String(fps)}>
                            {fps === 0 ? t('remote_desktop.quality_fps_unlimited') : `${fps} fps`}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      <span>{t('remote_desktop.quality_bitrate')}</span>
                      <select
                        value={String(qualityChoice.custom.maxBitrateBps)}
                        onChange={(event) => updateCustomQuality({
                          maxBitrateBps: Number((event.target as HTMLSelectElement).value),
                        })}
                      >
                        {REMOTE_DESKTOP_QUALITY_BITRATE_OPTIONS.map((bps) => (
                          <option key={bps} value={String(bps)}>
                            {bps === 0 ? t('remote_desktop.quality_bitrate_unlimited') : `${bps / 1_000_000} Mbps`}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      <span>{t('remote_desktop.quality_priority')}</span>
                      <select
                        value={qualityChoice.custom.priority}
                        onChange={(event) => updateCustomQuality({
                          priority: (event.target as HTMLSelectElement).value as RemoteDesktopQualityPreference['priority'],
                        })}
                      >
                        {QUALITY_PRIORITIES.map((priority) => (
                          <option key={priority} value={priority}>{t(`remote_desktop.quality_priority_${priority}`)}</option>
                        ))}
                      </select>
                    </label>
                  </div>
                )}
                {relayCapped && (
                  <p class="remote-desktop-quality-relay-cap">
                    {relayCapText} · {t('remote_desktop.quality_relay_cap_hint')}
                  </p>
                )}
                {nonDirectUncappedNotice && (
                  <p class="remote-desktop-quality-relay-cap">
                    {t('remote_desktop.quality_direct_only_capped_hint')}
                  </p>
                )}
                <p class="remote-desktop-quality-popover-note">{t('remote_desktop.quality_latency_guard_note')}</p>
              </div>
            // In fullscreen only the fullscreen element's subtree is painted.
            ), document.fullscreenElement ?? document.body)}
          </div>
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
          {(snapshot.signInScreen || snapshot.unlockAvailable || hasAutoUnlockCapability) && (() => {
            const unlockReady = snapshot.unlockEnabled ?? snapshot.inputEnabled;
            const isSignInScreen = snapshot.signInScreen === true;
            const label = isSignInScreen
              ? t('remote_desktop.unlock')
              : t('remote_desktop.enter_password');
            const actionHint = isSignInScreen
              ? t('remote_desktop.unlock_hint')
              : t('remote_desktop.enter_password_hint');
            return (
              <button
                type="button"
                class="remote-desktop-unlock-trigger"
                disabled={!unlockReady || !snapshot.unlockAvailable}
                title={!unlockReady
                  ? inputBlockedHint()
                  : (snapshot.unlockAvailable
                    ? actionHint
                    : t('remote_desktop.unlock_unconfigured'))}
                onClick={() => { clientRef.current?.requestUnlock(); }}
              >{label}</button>
            );
          })()}
          <div class="remote-desktop-quick-input" ref={quickInputTriggerRef}>
            <button
              type="button"
              aria-haspopup="dialog"
              aria-label={t('remote_desktop.quick_input')}
              aria-expanded={quickInputOpen}
              disabled={!hasQuickInputAuthority(clientRef.current)}
              title={inputBlockedHint()}
              onClick={() => {
                setToolsTrayOpen(false);
                if (quickInputOpen) closeQuickInput();
                else openQuickInput();
              }}
            >{t('remote_desktop.quick_input')}</button>
            <QuickInputPanel
              open={quickInputOpen}
              onClose={closeQuickInput}
              onSelect={sendQuickInputText}
              onSend={sendQuickInputText}
              agentType="claude-code"
              sessionName={remoteDesktopQuickInputHistoryKey(hostKey)}
              data={resolvedQuickData.data}
              loaded={resolvedQuickData.loaded}
              onAddCommand={resolvedQuickData.addCommand}
              onAddPhrase={resolvedQuickData.addPhrase}
              onRemoveCommand={resolvedQuickData.removeCommand}
              onRemovePhrase={resolvedQuickData.removePhrase}
              onRemoveHistory={resolvedQuickData.removeHistory}
              onRemoveSessionHistory={resolvedQuickData.removeSessionHistory}
              onClearHistory={resolvedQuickData.clearHistory}
              onClearSessionHistory={resolvedQuickData.clearSessionHistory}
              anchorRef={quickInputTriggerRef}
              quickOnly
              portalZIndex={REMOTE_DESKTOP_QUICK_INPUT_Z_INDEX}
              portalContainer={quickInputPortalContainer}
            />
          </div>
          <button
            type="button"
            class="remote-desktop-files-trigger"
            aria-expanded={filePanelOpen}
            aria-pressed={filePanelOpen}
            onClick={() => {
              setToolsTrayOpen(false);
              setFilePanelOpen((open) => !open);
            }}
          >{t('remote_desktop.files')}</button>
          {isKvmCapture && (
            <>
              <button
                type="button"
                class="remote-desktop-files-trigger kvm-msd-trigger"
                aria-expanded={kvmControls.msdDrawerOpen}
                onClick={() => {
                  setToolsTrayOpen(false);
                  setFilePanelOpen(false);
                  kvmControls.toggleMsdDrawer();
                }}
              >{t('kvm.msd_title')}</button>
              <button
                ref={kvmControls.atxTriggerRef}
                type="button"
                class="remote-desktop-files-trigger kvm-atx-trigger"
                disabled={!kvmDeviceControlsOperable}
                aria-expanded={kvmControls.atxMenuOpen && kvmDeviceControlsOperable}
                onClick={() => {
                  setToolsTrayOpen(false);
                  setFilePanelOpen(false);
                  kvmControls.toggleAtxMenu();
                }}
              >{t('kvm.atx_title')}</button>
              <select
                class="remote-desktop-files-trigger kvm-target-os-select"
                data-testid="kvm-target-os-selector"
                aria-label={t('kvm.target_os_label')}
                value={kvmTargetOsPref}
                onChange={(event) => {
                  const raw = (event.currentTarget as HTMLSelectElement).value;
                  if (raw === 'auto' || raw === KVM_TARGET_OS.WINDOWS || raw === KVM_TARGET_OS.MACOS || raw === KVM_TARGET_OS.LINUX) {
                    selectKvmTargetOsPreference(raw);
                  }
                }}
              >
                <option value="auto">{kvmTargetOsAutoLabel}</option>
                <option value={KVM_TARGET_OS.WINDOWS}>{kvmTargetOsLabel(KVM_TARGET_OS.WINDOWS)}</option>
                <option value={KVM_TARGET_OS.MACOS}>{kvmTargetOsLabel(KVM_TARGET_OS.MACOS)}</option>
                <option value={KVM_TARGET_OS.LINUX}>{kvmTargetOsLabel(KVM_TARGET_OS.LINUX)}</option>
              </select>
            </>
          )}
          </div>
          <div
            ref={toolsTrayRef}
            id={`remote-desktop-tools-tray-${machine.serverId}`}
            class="remote-desktop-toolbar-secondary"
          >
            {!mobileDevice && (
              <div class="remote-desktop-view-switch" role="group" aria-label={t('remote_desktop.scale_label')}>
                <button type="button" aria-pressed={viewScale === 'fit'} onClick={() => setRawViewScale('fit')}>{t('remote_desktop.fit')}</button>
                <button type="button" aria-pressed={viewScale === 'actual'} onClick={() => setRawViewScale('actual')}>{t('remote_desktop.actual_size')}</button>
                {fullscreen.supported && (
                  <button
                    type="button"
                    aria-pressed={fullscreen.active}
                    title={keyboardLockSupported() && snapshot.inputEnabled
                      ? t('remote_desktop.fullscreen_captures_shortcuts')
                      : undefined}
                    onClick={() => { void fullscreen.toggle(); }}
                  >{t(fullscreen.active ? 'remote_desktop.exit_fullscreen' : 'remote_desktop.fullscreen')}</button>
                )}
              </div>
            )}
            <button
              type="button"
              class="live-control-trigger-btn"
              aria-label={t('live_control.title')}
              title={t('live_control.title')}
              onClick={() => liveControlSessionHub.openDock('single', panelHostKey)}
            >{t('live_control.entry_button')}</button>
            <div class="remote-desktop-clipboard-switch" role="group" aria-label={t('remote_desktop.clipboard_label')}>
              {!isKvmCapture && (
                <>
                  <button
                    type="button"
                    class={`remote-desktop-clipboard-sync-toggle${clipboardSyncEnabled ? ' is-active' : ''}`}
                    aria-pressed={clipboardSyncEnabled}
                    title={t(clipboardSyncEnabled ? 'remote_desktop.clipboard_sync_hint_on' : 'remote_desktop.clipboard_sync_hint_off')}
                    onClick={toggleClipboardSync}
                  >{t('remote_desktop.clipboard_sync')}</button>
                  <button
                    type="button"
                    disabled={!snapshot.inputEnabled || clipboardStatus === 'copying'}
                    title={inputBlockedHint()}
                    onClick={() => { void copyRemoteSelection(); }}
                  >{t('common.copy')}</button>
                </>
              )}
              <button
                ref={pasteButtonRef}
                type="button"
                disabled={!snapshot.inputEnabled || clipboardStatus === 'pasting'}
                title={inputBlockedHint()}
                onClick={() => { void pasteLocalClipboard(); }}
              >{t('remote_desktop.paste_local_clipboard')}</button>
            </div>
            {!isKvmCapture && (
            <div class="remote-desktop-audio-switch" role="group" aria-label={t('remote_desktop.audio_label')}>
              <button
                type="button"
                class={`remote-desktop-audio-toggle${audioEnabled ? ' is-active' : ''}${audioBlocked ? ' is-blocked' : ''}`}
                aria-pressed={audioEnabled}
                title={audioBlocked
                  ? t('remote_desktop.audio_autoplay_blocked')
                  : t(audioEnabled ? 'remote_desktop.audio_hint_on' : 'remote_desktop.audio_hint_off')}
                onClick={toggleAudio}
              >
                <span class="remote-desktop-audio-icon" aria-hidden="true">
                  {audioEnabled ? (
                    <svg viewBox="0 0 20 20" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                      <polygon points="3 7.5 6.8 7.5 11.5 3.8 11.5 16.2 6.8 12.5 3 12.5" fill="currentColor" stroke="none" />
                      <path d="M14.2 7.2a4.2 4.2 0 0 1 0 5.6" />
                      <path d="M16.5 5a7.2 7.2 0 0 1 0 10" />
                    </svg>
                  ) : (
                    <svg viewBox="0 0 20 20" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                      <polygon points="3 7.5 6.8 7.5 11.5 3.8 11.5 16.2 6.8 12.5 3 12.5" fill="currentColor" stroke="none" />
                      <path d="m14.2 7.6 3.8 4.8" />
                      <path d="m18 7.6-3.8 4.8" />
                    </svg>
                  )}
                </span>
                <span>{t(audioEnabled ? 'remote_desktop.audio_on' : 'remote_desktop.audio_off')}</span>
              </button>
              {audioEnabled && audioBlocked && (
                <button
                  type="button"
                  class="remote-desktop-audio-retry"
                  title={t('remote_desktop.audio_autoplay_blocked')}
                  aria-label={t('remote_desktop.audio_retry')}
                  onClick={retryAudioPlay}
                >{t('remote_desktop.audio_retry')}</button>
              )}
              <input
                type="range"
                class="remote-desktop-audio-volume"
                min="0"
                max="1"
                step="0.05"
                value={audioVolume}
                aria-label={t('remote_desktop.audio_volume')}
                onInput={(event) => handleAudioVolumeChange(Number((event.target as HTMLInputElement).value))}
                onChange={(event) => handleAudioVolumeChange(Number((event.target as HTMLInputElement).value))}
              />
            </div>
            )}
            {!mobileDevice && (
              <div class="remote-desktop-zoom-switch" role="group" aria-label={t('remote_desktop.zoom_label')}>
                <button type="button" aria-label={t('remote_desktop.zoom_out')} disabled={viewport.scale <= 1} onClick={() => changeZoom(-0.5)}>−</button>
                <button type="button" aria-label={t('remote_desktop.zoom_reset')} disabled={viewport.scale === 1 && viewport.x === 0 && viewport.y === 0} onClick={() => commitViewport(INITIAL_REMOTE_DESKTOP_VIEWPORT)}>{Math.round(viewport.scale * 100)}%</button>
                <button type="button" aria-label={t('remote_desktop.zoom_in')} disabled={viewport.scale >= 4} onClick={() => changeZoom(0.5)}>+</button>
              </div>
            )}
          </div>
          {audioEnabled && audioBlocked && !toolsTrayOpen && (
            <button
              type="button"
              class="remote-desktop-audio-retry-quick"
              title={t('remote_desktop.audio_autoplay_blocked')}
              aria-label={t('remote_desktop.audio_retry')}
              onClick={retryAudioPlay}
            >{t('remote_desktop.audio_retry')}</button>
          )}
          <button
            ref={toolsTriggerRef}
            type="button"
            class={`remote-desktop-tools-trigger${toolsTrayOpen ? ' is-open' : ''}${clipboardSyncEnabled || audioEnabled ? ' has-active' : ''}${audioEnabled && audioBlocked ? ' has-warning' : ''}`}
            aria-haspopup="dialog"
            aria-expanded={toolsTrayOpen}
            aria-controls={`remote-desktop-tools-tray-${machine.serverId}`}
            aria-label={t('remote_desktop.more_tools')}
            title={t('remote_desktop.more_tools')}
            onClick={() => {
              setQualityCustomOpen(false);
              setToolsTrayOpen((open) => !open);
            }}
          >
            <svg viewBox="0 0 20 20" width="14" height="14" fill="currentColor" aria-hidden="true">
              <circle cx="4.5" cy="10" r="1.5" />
              <circle cx="10" cy="10" r="1.5" />
              <circle cx="15.5" cy="10" r="1.5" />
            </svg>
            {(clipboardSyncEnabled || audioEnabled) && (
              <span class="remote-desktop-tools-dots" aria-hidden="true">
                {clipboardSyncEnabled && <span class="is-cyan" />}
                {audioEnabled && <span class={audioBlocked ? 'is-amber' : 'is-emerald'} />}
              </span>
            )}
          </button>
          {!embedded && (
            <div class="remote-desktop-window-actions">
              <button
                type="button"
                class="subsession-minimize-btn remote-desktop-menubar-toggle"
                aria-pressed={effectiveMenuBarHidden}
                aria-label={t(effectiveMenuBarHidden ? 'remote_desktop.show_menubar' : 'remote_desktop.hide_menubar')}
                title={t(effectiveMenuBarHidden ? 'remote_desktop.show_menubar' : 'remote_desktop.hide_menubar')}
                onClick={() => {
                  if (menuBarHidden !== undefined) {
                    if (effectiveMenuBarHidden) onShowMenuBar?.();
                  } else {
                    setLocalMenuBarHidden((current) => !current);
                  }
                }}
              ><svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 12 5-5 5 5" /></svg></button>
              {!standalone && allowStandaloneWindow && (
                <button
                  type="button"
                  class="subsession-minimize-btn remote-desktop-open-window"
                  aria-label={t('remote_desktop.open_new_window')}
                  title={t('remote_desktop.open_new_window')}
                  onClick={() => {
                    if (openRemoteDesktopWindow(machine.serverId)) stopAndClose();
                  }}
                >↗</button>
              )}
              {/* Nothing to maximise into when the window IS the panel. */}
              {!standalone && (
                <DesktopWindowMaximizeButton
                  maximized={desktopMaximized}
                  class="subsession-minimize-btn remote-desktop-maximize"
                  onClick={() => setDesktopMaximized((current) => !current)}
                />
              )}
              <button
                type="button"
                class="subsession-close-btn remote-desktop-stop"
                aria-label={t('remote_desktop.stop')}
                title={t('remote_desktop.stop')}
                onClick={stopAndClose}
              >×</button>
            </div>
          )}
        </div>
        {(clipboardStatus !== 'idle' || kvmToastText) && (
          <span class="remote-desktop-clipboard-toast" role="status" aria-live="polite">
            {clipboardStatus !== 'idle' ? t(`remote_desktop.clipboard_${clipboardStatus}`) : kvmToastText}
          </span>
        )}
        </div>

        {!embedded && effectiveMenuBarHidden && (
          <RemoteDesktopMenuBarRestoreButton
            label={t('remote_desktop.show_menubar')}
            onRestore={() => {
              if (onShowMenuBar) onShowMenuBar();
              else setLocalMenuBarHidden(false);
            }}
          />
        )}

        {controlNotice && (
          <div class="remote-desktop-control-notice" role="alert">{controlNotice.text}</div>
        )}

        {displayModeMenu && (() => {
          const display = snapshot.displays.find((candidate) => candidate.id === displayModeMenu.displayId);
          if (!display?.available) return null;
          const isAutoDpi = autoDpiByDisplayId[display.id] === true;
          const recommendedDpiPercent = recommendRemoteDesktopDpiPercent(display.width, display.height);
          const currentDpiPercent = Math.round(display.dpiScale * 100);
          return (
            <div
              ref={displayModeMenuRef}
              class={`remote-desktop-resolution-menu ${REMOTE_DESKTOP_POINTER_OVERLAY_CLASS}`}
              role="menu"
              aria-label={t('remote_desktop.resolution_menu', { display: remoteDesktopDisplayName(t, snapshot.displays, display) })}
              style={{ left: `${displayModeMenu.x}px`, top: `${displayModeMenu.y}px` }}
            >
              <div class="remote-desktop-display-menu-columns">
                <div class="remote-desktop-resolution-col">
                  <strong>{t('remote_desktop.resolution_menu', { display: remoteDesktopDisplayName(t, snapshot.displays, display) })}</strong>
                  {displayModeOptions(display).map((mode) => (
                    <button
                      key={`${mode.width}x${mode.height}`}
                      type="button"
                      role="menuitemradio"
                      aria-checked={display.width === mode.width && display.height === mode.height}
                      // Clickable whenever this viewer holds control: when input is
                      // not ready the click still gets an explanation, which beats a
                      // grey button that never says why.
                      disabled={snapshot.mode !== REMOTE_DESKTOP_ACCESS_MODE.CONTROL}
                      onClick={() => {
                        clientRef.current?.setDisplayMode(display.id, mode.width, mode.height);
                        if (isAutoDpi) {
                          clientRef.current?.setDisplayScale(
                            display.id,
                            recommendRemoteDesktopDpiPercent(mode.width, mode.height),
                          );
                        }
                        setDisplayModeMenu(null);
                      }}
                    >
                      <span>{mode.label ?? `${mode.width}×${mode.height}`}</span>
                      <small>{mode.label ? `${mode.width}×${mode.height}` : ''}</small>
                    </button>
                  ))}
                  {display.modes === undefined && (
                    <small class="remote-desktop-resolution-note">
                      {t('remote_desktop.resolution_unreported')}
                    </small>
                  )}
                </div>
                <div class="remote-desktop-dpi-col">
                  <strong>{t('remote_desktop.dpi_menu')}</strong>
                  <button
                    type="button"
                    role="menuitemradio"
                    class="remote-desktop-dpi-auto"
                    data-testid="remote-desktop-dpi-auto"
                    aria-label={t('remote_desktop.dpi_auto', { percent: recommendedDpiPercent })}
                    aria-checked={isAutoDpi}
                    disabled={snapshot.mode !== REMOTE_DESKTOP_ACCESS_MODE.CONTROL}
                    onClick={() => {
                      setAutoDpiByDisplayId((current) => ({ ...current, [display.id]: true }));
                      clientRef.current?.setDisplayScale(display.id, recommendedDpiPercent);
                      setDisplayModeMenu(null);
                    }}
                  >
                    <span>{t('remote_desktop.dpi_auto', { percent: recommendedDpiPercent })}</span>
                  </button>
                  <div class="remote-desktop-dpi-options" role="group" aria-label={t('remote_desktop.dpi_menu')}>
                    {REMOTE_DESKTOP_DPI_SCALE_PERCENTS.map((dpiScalePercent) => (
                      <button
                        key={dpiScalePercent}
                        type="button"
                        role="menuitemradio"
                        aria-label={`${dpiScalePercent}% DPI`}
                        aria-checked={!isAutoDpi && currentDpiPercent === dpiScalePercent}
                        disabled={snapshot.mode !== REMOTE_DESKTOP_ACCESS_MODE.CONTROL}
                        onClick={() => {
                          setAutoDpiByDisplayId((current) => (
                            current[display.id] ? { ...current, [display.id]: false } : current
                          ));
                          clientRef.current?.setDisplayScale(display.id, dpiScalePercent);
                          setDisplayModeMenu(null);
                        }}
                      >{dpiScalePercent}%</button>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          );
        })()}

        <div
          ref={stageRef}
          class={`remote-desktop-stage is-${viewScale} ${snapshot.inputEnabled ? 'is-controlling' : 'is-viewing'}${keyboardFitSize && viewScale === 'fit' ? ' is-keyboard-locked' : ''}`}
          data-target-platform={targetPlatform ?? undefined}
          aria-busy={mediaRecovering || undefined}
          tabIndex={desktopExternalImeActive ? -1 : (snapshot.inputEnabled ? 0 : -1)}
          onMouseDown={(event) => {
            if (!desktopExternalImeActive || keepMobileKeyboardFocus() || lastDesktopPointerTypeRef.current === 'touch') {
              return;
            }
            event.preventDefault();
            focusDesktopInputTarget('mouse');
          }}
          onPointerMove={onStagePointerMove}
          onMouseMove={onStageMouseMove}
          onMouseEnter={onStageMouseMove}
          onPointerDown={(event) => onPointerButton(event, true)}
          onPointerUp={(event) => onPointerButton(event, false)}
          // A tap on the picture is not a focus change: WebKit blurs the
          // focused field for one, which closes the phone keyboard. Dragging
          // and pinching never did, which is why only taps closed it.
          onTouchEnd={(event) => {
            if (!mobileKeyboardField()) return;
            event.preventDefault();
            keepMobileKeyboardFocus();
          }}
          onPointerCancel={(event) => {
            if (event.pointerType === 'touch') onTouchEnd(event, true);
            if (event.pointerType !== 'touch'
              && desktopPointerPressesRef.current.delete(event.pointerId)) {
              lastDesktopClickRef.current = null;
            }
            if (commandMiddleDragPointerRef.current === event.pointerId) {
              commandMiddleDragPointerRef.current = null;
            }
            clientRef.current?.releasePointerButtons();
          }}
          onLostPointerCapture={(event) => {
            if (event.pointerType === 'touch' && touchPointsRef.current.has(event.pointerId)) {
              onTouchEnd(event, true);
            }
            if (event.pointerType !== 'touch'
              && desktopPointerPressesRef.current.delete(event.pointerId)) {
              lastDesktopClickRef.current = null;
            }
            if (commandMiddleDragPointerRef.current === event.pointerId) {
              commandMiddleDragPointerRef.current = null;
            }
            clientRef.current?.releasePointerButtons();
          }}
          onWheel={onWheel}
          onKeyDown={(event) => onKey(event, true)}
          onKeyUp={(event) => onKey(event, false)}
          onFocus={(event) => {
            if (event.target === event.currentTarget || event.target === desktopExternalImeInputRef.current) {
              stageFocusedRef.current = true;
              setStageFocused(true);
            }
          }}
          onBlur={(event) => {
            const nextTarget = (event as FocusEvent).relatedTarget;
            if (nextTarget && nextTarget === desktopExternalImeInputRef.current) {
              return;
            }
            if (!nextTarget && snapshotStateRef.current === REMOTE_DESKTOP_STATE.SWITCHING_DISPLAY && stageFocusedRef.current) {
              pendingDesktopFocusRestoreRef.current = true;
            } else {
              pendingDesktopFocusRestoreRef.current = false;
            }
            stageFocusedRef.current = false;
            setStageFocused(false);
            releaseCapturedInput();
          }}
          // A remote screen: the browser's own menu (copy, save video, select)
          // is meaningless on it whether or not this session controls it.
          onContextMenu={(event) => event.preventDefault()}
          onCompositionEnd={(event) => {
            if (snapshot.inputEnabled) clientRef.current?.text((event as CompositionEvent).data);
          }}
          onCopy={(event) => onStageCopy(event as ClipboardEvent)}
          onCut={(event) => onStageCut(event as ClipboardEvent)}
          onPaste={(event) => onStagePaste(event as ClipboardEvent)}
        >
          {desktopExternalImeActive && (
            <textarea
              ref={desktopExternalImeInputRef}
              class="remote-desktop-external-ime-input"
              {...{ [REMOTE_DESKTOP_IME_INPUT_ATTR]: 'true' }}
              rows={1}
              tabIndex={0}
              aria-hidden="true"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellcheck={false}
              onFocus={(event) => {
                event.stopPropagation();
                stageFocusedRef.current = true;
                setStageFocused(true);
              }}
              onBlur={(event) => {
                event.stopPropagation();
                resetDesktopExternalImeState(event.currentTarget as HTMLTextAreaElement);
                const nextTarget = (event as FocusEvent).relatedTarget;
                if (nextTarget && nextTarget === stageRef.current) {
                  return;
                }
                if (!nextTarget && snapshotStateRef.current === REMOTE_DESKTOP_STATE.SWITCHING_DISPLAY && stageFocusedRef.current) {
                  pendingDesktopFocusRestoreRef.current = true;
                } else {
                  pendingDesktopFocusRestoreRef.current = false;
                }
                stageFocusedRef.current = false;
                setStageFocused(false);
                releaseCapturedInput();
              }}
              onCompositionStart={(event) => {
                event.stopPropagation();
                desktopExternalImeComposingRef.current = true;
                desktopExternalImeLastCompositionRef.current = null;
              }}
              onCompositionEnd={(event) => {
                event.stopPropagation();
                desktopExternalImeComposingRef.current = false;
                const input = event.currentTarget as HTMLTextAreaElement;
                const committed = (event as CompositionEvent).data || input.value;
                input.value = '';
                if (!snapshot.inputEnabled || !committed) {
                  desktopExternalImeLastCompositionRef.current = null;
                  return;
                }
                desktopExternalImeLastCompositionRef.current = { value: committed, at: Date.now() };
                submitDesktopExternalImeText(committed);
              }}
              onBeforeInput={(event) => {
                const inputType = (event as InputEvent).inputType;
                if (inputType === 'insertFromPaste' || inputType === 'insertFromDrop') {
                  event.stopPropagation();
                  event.preventDefault();
                }
              }}
              onInput={(event) => {
                event.stopPropagation();
                const input = event.currentTarget as HTMLTextAreaElement;
                if (desktopExternalImeComposingRef.current || Boolean((event as InputEvent).isComposing)) {
                  return;
                }
                const value = input.value;
                input.value = '';
                if (!snapshot.inputEnabled || !value) return;
                const last = desktopExternalImeLastCompositionRef.current;
                desktopExternalImeLastCompositionRef.current = null;
                if (last && last.value === value && Date.now() - last.at < DESKTOP_EXTERNAL_IME_DEDUPE_MS) {
                  return;
                }
                submitDesktopExternalImeText(value);
              }}
              onKeyDown={(event) => {
                if (isRemoteDesktopImeComposingKeyEvent(event, desktopExternalImeComposingRef.current)) {
                  event.stopPropagation();
                  return;
                }
                onKey(event, true);
              }}
              onKeyUp={(event) => {
                if (
                  isRemoteDesktopImeComposingKeyEvent(event, desktopExternalImeComposingRef.current)
                  && remoteDesktopModifierKind(event.code) === null
                ) {
                  event.stopPropagation();
                  return;
                }
                onKey(event, false);
              }}
              onCopy={(event) => {
                event.stopPropagation();
                if (!snapshot.inputEnabled || !clipboardSyncEnabled) {
                  event.preventDefault();
                  return;
                }
                onStageCopy(event as ClipboardEvent);
              }}
              onCut={(event) => {
                event.stopPropagation();
                if (!snapshot.inputEnabled || !clipboardSyncEnabled) {
                  event.preventDefault();
                  return;
                }
                onStageCut(event as ClipboardEvent);
              }}
              onPaste={(event) => {
                event.stopPropagation();
                event.preventDefault();
                const input = event.currentTarget as HTMLTextAreaElement;
                onStagePaste(event as ClipboardEvent);
                input.value = '';
              }}
            />
          )}
          <video
            key={videoSurfaceKey}
            ref={videoRef}
            autoplay
            playsInline
            muted
            disablePictureInPicture
            disableRemotePlayback
            draggable={false}
            onLoadedData={(event) => {
              recordVideoDiagnostic(
                REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.VIDEO_LOADED_DATA,
              );
              if (!mediaPresentedRef.current) {
                mediaPresentedRef.current = true;
                setMediaPresented(true);
              }
              const target = event.currentTarget;
              if (typeof target.requestVideoFrameCallback !== 'function'
                && target.srcObject
                && target.videoWidth > 0
                && target.videoHeight > 0) {
                layoutSwitchAwaitingFreshFrameRef.current = false;
                clientRef.current?.noteFirstFramePresented?.(
                  target.videoWidth,
                  target.videoHeight,
                  mediaStreamGenerationRef.current ?? undefined,
                );
                clientRef.current?.acknowledgePresentedFrame(
                  target.videoWidth,
                  target.videoHeight,
                );
              }
            }}
            style={{
              ...(viewScale === 'actual' && selectedDisplay
                ? { width: `${selectedDisplay.width}px`, height: `${selectedDisplay.height}px` }
                : viewScale === 'fit' && keyboardFitSize
                  ? { width: `${keyboardFitSize.width}px`, height: `${keyboardFitSize.height}px` }
                  : {}),
              transform: `translate3d(${viewport.x}px, ${viewport.y}px, 0) scale(${viewport.scale})`,
              transformOrigin: 'center center',
            }}
            aria-label={t('remote_desktop.video_label', { machine: machine.displayName })}
          />
          <audio
            ref={audioRef}
            style={{ display: 'none' }}
            aria-label={t('remote_desktop.audio_label')}
          />
          <canvas
            ref={lastFrameCanvasRef}
            class={`remote-desktop-last-frame ${mediaRecovering && hasCachedFrame ? 'is-visible' : ''}`.trim()}
            style={{
              ...(viewScale === 'actual' && selectedDisplay
                ? { width: `${selectedDisplay.width}px`, height: `${selectedDisplay.height}px` }
                : viewScale === 'fit' && keyboardFitSize
                  ? { width: `${keyboardFitSize.width}px`, height: `${keyboardFitSize.height}px` }
                  : {}),
              transform: `translate3d(${viewport.x}px, ${viewport.y}px, 0) scale(${viewport.scale})`,
              transformOrigin: 'center center',
            }}
            aria-hidden="true"
          />
          {mediaRecovering && hasCachedFrame && (
            <div class="remote-desktop-media-recovery" role="status" aria-live="polite">
              {t('remote_desktop.media_recovering')}
            </div>
          )}
          {currentStreamPresented && !mediaRecovering && (
            <div
              class="remote-desktop-input-surface"
              data-testid="remote-desktop-input-surface"
              aria-hidden="true"
              onPointerMove={onInputSurfacePointerMove}
              onMouseMove={onInputSurfaceMouseMove}
              onMouseEnter={onInputSurfaceMouseMove}
            />
          )}
          {mobileInputMode === 'mouse' && (
            <>
              <div
                class="remote-desktop-virtual-pointer"
                aria-hidden="true"
                style={{ left: `${virtualMouse.x}px`, top: `${virtualMouse.y}px` }}
              />
              <RemoteDesktopVirtualMouseBar
                inputEnabled={snapshot.inputEnabled}
                onButtonPointer={onVirtualMouseButton}
                onWheelPointerDown={beginVirtualMouseWheel}
                onHandlePointerDown={beginVirtualMouseMove}
                onPointerMove={onVirtualMouseMove}
                onPointerUp={endVirtualMouseDrag}
                onPointerCancel={cancelVirtualMousePointer}
                onLostPointerCapture={cancelVirtualMousePointer}
              />
            </>
          )}
          {mobileInputMode === 'touch' && snapshot.inputEnabled && (
            <>
              {/* The actual cursor position -- exactly where a click lands --
                  stays uncovered by the finger, which sits on the ring below
                  it instead. is-touch-ring-marker keeps this hidden outside
                  a coarse (touch) pointer, matching the ring itself -- touch
                  mode is the default even on a desktop app driven by a real
                  mouse, where this would otherwise render as a stray cursor
                  frozen at the stage center. */}
              <div
                class="remote-desktop-virtual-pointer is-touch-ring-marker"
                aria-hidden="true"
                style={{ left: `${virtualMouse.x}px`, top: `${virtualMouse.y}px` }}
              />
              <button
                type="button"
                class={`remote-desktop-touch-ring ${touchRingArmed ? 'is-right' : ''}`.trim()}
                aria-label={t('remote_desktop.touch_ring')}
                draggable={false}
                style={{
                  // The handle may move inward at an edge; the cursor and
                  // its remote click point must not. CSS also re-clamps on
                  // restore before a ResizeObserver callback can arrive.
                  '--touch-ring-x': `${virtualMouse.x}px`,
                  '--touch-ring-y': `${virtualMouse.y + TOUCH_RING_OFFSET_Y_PX}px`,
                }}
                // iOS can still synthesize its magnifying loupe from a native
                // TouchEvent even though the PointerEvent was prevented and
                // touch-action is none. The ring never needs a browser-native
                // click: its pointer handlers below own tap, drag and hold.
                onTouchStart={(event) => event.preventDefault()}
                onContextMenu={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                }}
                onDragStart={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                }}
                onPointerDown={beginTouchRing}
                onPointerMove={onTouchRingMove}
                onPointerUp={endTouchRing}
                onPointerCancel={cancelTouchRing}
                onLostPointerCapture={cancelTouchRing}
              />
            </>
          )}
          {mobileDevice && showMacSpaceSwitcher && !mobileTextOpen && (
            <RemoteDesktopMacSpaceSwitcher
              inputEnabled={snapshot.inputEnabled}
              elevated={mobileInputMode === 'mouse'}
              onSwitchSpace={handleSwitchMacSpace}
            />
          )}
          <button
            type="button"
            class="remote-desktop-keyboard-trigger"
            aria-label={t('remote_desktop.mobile_keyboard')}
            aria-expanded={mobileTextOpen}
            aria-pressed={mobileTextOpen}
            disabled={!snapshot.inputEnabled}
            hidden={mobileTextOpen}
            onPointerDown={(event) => event.stopPropagation()}
            onPointerMove={(event) => event.stopPropagation()}
            onPointerUp={(event) => event.stopPropagation()}
            onPointerCancel={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
            onKeyUp={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              openMobileKeyboard();
            }}
          ><span aria-hidden="true">⌨</span></button>
          {showKvmTargetOsPrompt && (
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
              onPointerDown={(event) => event.stopPropagation()}
              onPointerMove={(event) => event.stopPropagation()}
              onPointerUp={(event) => event.stopPropagation()}
              onKeyDown={(event) => event.stopPropagation()}
              onKeyUp={(event) => event.stopPropagation()}
              onWheel={(event) => event.stopPropagation()}
            >
              <span>{t('kvm.target_os_prompt_title')}</span>
              <div class="remote-desktop-quality-switch" role="group" aria-label={t('kvm.target_os_label')}>
                <button
                  type="button"
                  onClick={() => selectKvmTargetOsPreference(KVM_TARGET_OS.WINDOWS)}
                >{kvmTargetOsLabel(KVM_TARGET_OS.WINDOWS)}</button>
                <button
                  type="button"
                  onClick={() => selectKvmTargetOsPreference(KVM_TARGET_OS.MACOS)}
                >{kvmTargetOsLabel(KVM_TARGET_OS.MACOS)}</button>
                <button
                  type="button"
                  onClick={() => selectKvmTargetOsPreference(KVM_TARGET_OS.LINUX)}
                >{kvmTargetOsLabel(KVM_TARGET_OS.LINUX)}</button>
              </div>
              <button
                type="button"
                class="remote-desktop-files-trigger"
                onClick={() => setKvmTargetOsPromptDismissed(true)}
              >{t('kvm.target_os_prompt_later')}</button>
            </div>
          )}
          {!currentStreamPresented && !mediaPresented && !hasCachedFrame && (
            <div class="remote-desktop-stage-placeholder" role="status">
              {snapshot.state === REMOTE_DESKTOP_STATE.FAILED ? (
                isWebRtcUnavailable ? (
                  <>
                    <span>{t('remote_desktop.webrtc_unavailable')}</span>
                    <button
                      type="button"
                      disabled={!resolveRemoteDesktopBrowserOpenUrl(machine.serverId)}
                      onClick={() => void openInBrowser()}
                    >
                      {t('remote_desktop.open_in_browser')}
                    </button>
                  </>
                ) : (
                  <>
                    <span>
                      {snapshot.terminalReason === REMOTE_DESKTOP_TERMINAL_REASON.SESSION_LIMIT
                        ? t('remote_desktop.session_in_use')
                        : t('remote_desktop.failed', { reason: snapshot.error ?? snapshot.terminalReason ?? '' })}
                    </span>
                    <button type="button" onClick={retryConnection}>
                      {t('remote_desktop.retry')}
                    </button>
                  </>
                )
              ) : (
                <div class="remote-desktop-connection-progress">
                  <strong>
                    {snapshot.state === REMOTE_DESKTOP_STATE.RECONNECTING
                      ? t('remote_desktop.connection_retrying', { count: Math.max(1, snapshot.reconnectCount ?? 1) })
                      : t('remote_desktop.connection_optimizing')}
                  </strong>
                  {snapshot.state === REMOTE_DESKTOP_STATE.RECONNECTING
                    && (snapshot.terminalReason ?? snapshot.error) && (
                    // A reconnect with no reason is the same silent failure as
                    // a click that does nothing: the viewer cannot tell a lost
                    // network from a node that refused, and neither can anyone
                    // they report it to.
                    <small class="remote-desktop-retry-reason">
                      {t('remote_desktop.connection_retrying_reason', {
                        reason: snapshot.terminalReason ?? snapshot.error,
                      })}
                    </small>
                  )}
                  {/* Four dots, one per stage. The stage names stay in the DOM
                      for screen readers -- dropping them would leave a
                      non-sighted user with four unlabelled shapes and no way to
                      tell which part of connecting is slow. */}
                  <ol
                    class="remote-desktop-connection-dots"
                    aria-label={t('remote_desktop.connection_progress')}
                  >
                    {REMOTE_DESKTOP_CONNECTION_STEPS.map((step, index) => {
                      const complete = index < activeConnectionStep;
                      const current = index === activeConnectionStep;
                      return (
                        <li
                          key={step}
                          class={complete ? 'is-complete' : current ? 'is-current' : 'is-pending'}
                          aria-current={current ? 'step' : undefined}
                          title={t(`remote_desktop.connection_steps.${step}`)}
                        >
                          <span class="remote-desktop-connection-dot" aria-hidden="true" />
                          <span class="remote-desktop-connection-step-label">
                            {t(`remote_desktop.connection_steps.${step}`)}
                          </span>
                        </li>
                      );
                    })}
                  </ol>
                </div>
              )}
            </div>
          )}
          <div
            class="remote-desktop-touch-hint"
            hidden={mobileTextOpen || mobileInputMode !== 'mouse'}
          >
            {mobileInputMode === 'mouse' && (
              <span>{t('remote_desktop.mouse_hint')}</span>
            )}
          </div>
        </div>

        {/* Docked below the stage in normal flow (a grid row of its own, not an
            overlay on top of the video) so opening it shrinks the visible
            remote screen instead of covering it -- the previous floating panel
            sat on top of the video and, combined with the OS's own on-screen
            keyboard underneath it, could blot out most of a phone screen.
            While the OS keyboard is up the whole panel ends at its top edge
            (see the panel's own height above), so this row still sits
            directly on the keyboard and the stage is re-fitted above it. */}
        {mobileTextOpen && (
          <MobileComputerKeyboard
            inputEnabled={snapshot.inputEnabled}
            targetPlatform={targetPlatform}
            onClose={closeMobileKeyboard}
            capitals={computerKeyboardCapitals}
            onCapitalsChange={setComputerKeyboardCapitals}
            tab={mobileKeyboardTab}
            onTabChange={(nextTab) => {
              // Release stage focus when switching to the mobile IME tab so
              // focusRemoteDesktopMobileInput can focus the IME textarea.
              if (nextTab === 'ime' && isDesktopInputFocused()) {
                (document.activeElement as HTMLElement | null)?.blur?.();
              }
              setMobileKeyboardTab(nextTab);
            }}
            imeInputRef={mobileTextInputRef}
            voiceAvailable={voiceAvailable}
            onVoiceTrigger={() => {
              releaseCapturedInput();
              VoiceInput.primeVoiceGesture?.({ deferAudioPause: false, projectKey: null });
              setRemoteVoiceOpen(true);
            }}
            onImeText={(text) => {
              clientRef.current?.text(text);
            }}
            onImeEditingKey={(editingKey) => {
              sendMobileShortcut([editingKey]);
            }}
            onKeyPress={sendComputerKeyboardKey}
            onModifierKey={(code, keyName, down, modifiers) => {
              clientRef.current?.key(code, keyName, down, false, modifiers);
            }}
            heldModifiers={heldModifiers}
            onHeldModifiersChange={commitHeldModifiers}
          />
        )}

        {filePanelOpen && fileDrawerMinimized && (() => {
          // Minimized to the corner of the window it belongs to, still showing
          // what it is doing: a ring rather than a number, because the point of
          // minimizing is to stop reading and keep watching.
          const { active, progress } = activeTransferProgress(transfers);
          const circumference = 2 * Math.PI * 13;
          return (
            <button
              type="button"
              class={`remote-desktop-file-badge ${REMOTE_DESKTOP_POINTER_OVERLAY_CLASS}`}
              aria-label={active > 0
                ? t('remote_desktop.transfers_running', { count: active, progress })
                : t('remote_desktop.restore_files')}
              title={active > 0
                ? t('remote_desktop.transfers_running', { count: active, progress })
                : t('remote_desktop.restore_files')}
              onClick={() => setFileDrawerMinimized(false)}
            >
              <svg viewBox="0 0 32 32" aria-hidden="true">
                <circle class="remote-desktop-file-badge-track" cx="16" cy="16" r="13" />
                {active > 0 && (
                  <circle
                    class="remote-desktop-file-badge-ring"
                    cx="16"
                    cy="16"
                    r="13"
                    style={{
                      strokeDasharray: `${circumference}`,
                      strokeDashoffset: `${circumference * (1 - progress / 100)}`,
                    }}
                  />
                )}
              </svg>
              <span aria-hidden="true">{active > 0 ? `${progress}%` : '⇱'}</span>
            </button>
          );
        })()}

        {filePanelOpen && !fileDrawerMinimized && (
          // Covers the whole remote desktop window rather than floating over it.
          // A draggable window here fought the desktop for pointer input at its
          // edges and could not move anyway once it was this large, so the size
          // that makes it useful is the size that makes a window pointless.
          <aside
            class={`${mobileDevice ? 'is-mobile ' : ''}remote-desktop-file-drawer ${REMOTE_DESKTOP_OVERLAY_CLASS}`}
            aria-label={t('remote_desktop.files')}
          >
            <div class="remote-desktop-file-drawer-head">
              <div class="remote-desktop-file-drawer-copy">
                <strong>{t('remote_desktop.files')}</strong>
                <span
                  title={mobileDevice
                    ? ((supportsDirectoryTransfer ? destinationDirectory : fetchSourcePath) || undefined)
                    : undefined}
                >
                  {mobileDevice
                    ? `${machine.displayName} · ${supportsDirectoryTransfer
                      ? (destinationDirectory || t('remote_desktop.choose_destination_folder'))
                      : supportsPathHandleTransfer
                        ? (fetchSourcePath || t('remote_desktop.fetch_path'))
                        : t('remote_desktop.file_destination_upgrade_hint')}`
                    : t('remote_desktop.file_transfer_hint')}
                </span>
              </div>
              <div class="remote-desktop-file-drawer-actions">
                <button
                  type="button"
                  class="remote-desktop-file-control"
                  aria-label={t('remote_desktop.minimize_files')}
                  title={t('remote_desktop.minimize_files')}
                  onClick={() => setFileDrawerMinimized(true)}
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M3.5 8h9" />
                  </svg>
                </button>
                <button
                  type="button"
                  class="remote-desktop-file-control is-close"
                  aria-label={t('remote_desktop.close_files')}
                  title={t('remote_desktop.close_files')}
                  onClick={() => setFilePanelOpen(false)}
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <path d="m4.5 4.5 7 7m0-7-7 7" />
                  </svg>
                </button>
              </div>
            </div>

            <input
              ref={fileInputRef}
              type="file"
              hidden
              multiple
              onChange={(event) => {
                const files = Array.from((event.currentTarget as HTMLInputElement).files ?? []);
                if (files.length > 0) stageLocalFiles(files);
                (event.currentTarget as HTMLInputElement).value = '';
              }}
            />

            {mobileDevice ? (
              <>
                <div class="remote-desktop-mobile-explorer">
                  <section class="remote-desktop-file-pane remote-desktop-file-pane-remote" aria-label={t('remote_desktop.remote_files')}>
                    <div class="remote-desktop-remote-browser">
                      {renderRemoteBrowserContent()}
                    </div>
                  </section>
                </div>

                <div class="remote-desktop-mobile-dock">
                  {mobileQueueOpen && (
                    <section class="remote-desktop-mobile-queue-sheet" aria-label={t('remote_desktop.transfer_queue')}>
                      <div class="remote-desktop-transfer-queue-head">
                        <div>
                          <strong>{t('remote_desktop.transfer_queue')}</strong>
                          <span>{t('remote_desktop.transfer_queue_count', { count: transfers.length })}</span>
                        </div>
                        <div class="remote-desktop-mobile-queue-head-actions">
                          <button
                            type="button"
                            disabled={!hasFinishedTransfers}
                            onClick={clearCompletedTransfers}
                          >{t('remote_desktop.clear_completed_transfers')}</button>
                          <button
                            type="button"
                            aria-label={t('remote_desktop.mobile_close_queue')}
                            title={t('remote_desktop.mobile_close_queue')}
                            onClick={() => setMobileQueueOpen(false)}
                          >×</button>
                        </div>
                      </div>
                      {renderTransferList()}
                      {transferError && <span class="remote-desktop-mobile-queue-error" role="alert">{transferError}</span>}
                    </section>
                  )}

                  {transferError && !mobileQueueOpen && (
                    <div class="remote-desktop-mobile-transfer-error" role="alert">{transferError}</div>
                  )}
                  {selectedLocalFiles.length > 0 && (
                    <div class="remote-desktop-mobile-staged-strip" aria-label={t('remote_desktop.local_files')}>
                      <div class="remote-desktop-mobile-staged-chips">
                        {selectedLocalFiles.map((file) => (
                          <div class="remote-desktop-mobile-staged-chip" key={`${file.name}:${file.size}:${file.lastModified}`}>
                            <span title={file.name}>{file.name}</span>
                            <small>{formatByteSize(file.size)}</small>
                            <button
                              type="button"
                              aria-label={t('remote_desktop.remove_selected_file', { name: file.name })}
                              onClick={() => setSelectedLocalFiles((current) => current.filter((candidate) => candidate !== file))}
                            >×</button>
                          </div>
                        ))}
                      </div>
                      <div class="remote-desktop-mobile-staged-controls">
                        <button
                          type="button"
                          class="remote-desktop-mobile-chip-btn"
                          onClick={() => fileInputRef.current?.click()}
                        >+ {t('remote_desktop.mobile_add_more_files')}</button>
                        <button
                          type="button"
                          class="remote-desktop-mobile-chip-btn"
                          onClick={() => setSelectedLocalFiles([])}
                        >{t('remote_desktop.clear_selection')}</button>
                      </div>
                    </div>
                  )}
                  <div class="remote-desktop-mobile-action-bar" aria-label={t('remote_desktop.transfer_actions')}>
                    {selectedLocalFiles.length === 0 ? (
                      <button
                        type="button"
                        class="remote-desktop-mobile-action-btn is-upload"
                        onClick={() => fileInputRef.current?.click()}
                      >
                        <span aria-hidden="true">↑</span>
                        <span class="remote-desktop-mobile-action-label">{t('remote_desktop.mobile_choose_upload')}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        class="remote-desktop-mobile-action-btn is-primary"
                        aria-label={t('remote_desktop.send_to_remote')}
                        title={supportsDirectoryTransfer && !destinationDirectory
                          ? t('remote_desktop.choose_destination_first')
                          : t('remote_desktop.send_to_remote')}
                        disabled={supportsDirectoryTransfer && !destinationDirectory}
                        onClick={sendSelectedFiles}
                      >
                        <span aria-hidden="true">↑</span>
                        <span class="remote-desktop-mobile-action-label">
                          {t('remote_desktop.mobile_send_count', { count: selectedLocalFiles.length })}
                        </span>
                      </button>
                    )}
                    <button
                      type="button"
                      class={`remote-desktop-mobile-action-btn is-download${fetchSourcePath ? ' is-ready' : ''}`}
                      aria-label={t('remote_desktop.fetch_to_local')}
                      title={fetchSourcePath || t('remote_desktop.select_remote_file')}
                      disabled={!fetchSourcePath}
                      onClick={() => { void fetchFile(fetchSourcePath); }}
                    >
                      <span aria-hidden="true">↓</span>
                      <span class="remote-desktop-mobile-action-label">
                        {fetchSourcePath
                          ? (fetchSourcePath.split(/[/\\]/).pop() || t('remote_desktop.mobile_download_selected'))
                          : t('remote_desktop.mobile_download_selected')}
                      </span>
                    </button>
                    <button
                      type="button"
                      class={`remote-desktop-mobile-queue-pill${mobileQueueOpen ? ' is-open' : ''}${activeTransferCount > 0 ? ' is-active' : ''}`}
                      aria-expanded={mobileQueueOpen}
                      aria-label={t('remote_desktop.transfer_queue')}
                      onClick={() => setMobileQueueOpen((open) => !open)}
                    >
                      {activeTransferCount > 0 && <span class="remote-desktop-mobile-queue-dot" aria-hidden="true" />}
                      <span>{t('remote_desktop.mobile_transfers_pill')}</span>
                      <span class="remote-desktop-mobile-queue-count">{transfers.length}</span>
                    </button>
                  </div>
                </div>
              </>
            ) : (
              <>
                <div class="remote-desktop-file-explorer">
                  <section class="remote-desktop-file-pane remote-desktop-file-pane-local" aria-label={t('remote_desktop.local_files')}>
                    <div class="remote-desktop-file-pane-head">
                      <div>
                        <span>{t('remote_desktop.local_badge')}</span>
                        <strong>{t('remote_desktop.local_files')}</strong>
                      </div>
                      <div class="remote-desktop-file-pane-actions">
                        <button type="button" onClick={() => fileInputRef.current?.click()}>
                          {t('remote_desktop.choose_local_files')}
                        </button>
                        <button
                          type="button"
                          disabled={selectedLocalFiles.length === 0}
                          onClick={() => setSelectedLocalFiles([])}
                        >{t('remote_desktop.clear_selection')}</button>
                      </div>
                    </div>
                    <div class="remote-desktop-file-path">{t('remote_desktop.browser_selected_files')}</div>
                    <div
                      class={`remote-desktop-local-file-list${fileDropActive ? ' is-active' : ''}`}
                      onDragEnter={(event) => {
                        event.preventDefault();
                        setFileDropActive(true);
                      }}
                      onDragOver={(event) => {
                        event.preventDefault();
                        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
                        setFileDropActive(true);
                      }}
                      onDragLeave={(event) => {
                        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFileDropActive(false);
                      }}
                      onDrop={(event) => {
                        event.preventDefault();
                        setFileDropActive(false);
                        stageLocalFiles(Array.from(event.dataTransfer?.files ?? []));
                      }}
                    >
                      {selectedLocalFiles.length === 0 ? (
                        <button type="button" class="remote-desktop-file-empty" onClick={() => fileInputRef.current?.click()}>
                          <strong>{t('remote_desktop.drop_files_here')}</strong>
                          <small>{t('remote_desktop.local_selection_hint')}</small>
                        </button>
                      ) : selectedLocalFiles.map((file) => (
                        <div class="remote-desktop-local-file-row" key={`${file.name}:${file.size}:${file.lastModified}`}>
                          <span title={file.name}>{file.name}</span>
                          <small>{formatByteSize(file.size)}</small>
                          <button
                            type="button"
                            aria-label={t('remote_desktop.remove_selected_file', { name: file.name })}
                            onClick={() => setSelectedLocalFiles((current) => current.filter((candidate) => candidate !== file))}
                          >{t('remote_desktop.remove_file')}</button>
                        </div>
                      ))}
                    </div>
                  </section>

                  <div class="remote-desktop-file-direction-actions" aria-label={t('remote_desktop.transfer_actions')}>
                    <button
                      type="button"
                      aria-label={t('remote_desktop.send_to_remote')}
                      disabled={selectedLocalFiles.length === 0 || (supportsDirectoryTransfer && !destinationDirectory)}
                      onClick={sendSelectedFiles}
                    >
                      <strong>{t('remote_desktop.send_to_remote')}</strong>
                      <small>{selectedLocalFiles.length > 0
                        ? t('remote_desktop.selected_files_count', { count: selectedLocalFiles.length })
                        : t('remote_desktop.select_local_files')}</small>
                    </button>
                    <button
                      type="button"
                      aria-label={t('remote_desktop.fetch_to_local')}
                      disabled={!fetchSourcePath}
                      onClick={() => { void fetchFile(fetchSourcePath); }}
                    >
                      <strong>{t('remote_desktop.fetch_to_local')}</strong>
                      <small>{fetchSourcePath
                        ? fetchSourcePath.split(/[/\\]/).pop()
                        : t('remote_desktop.select_remote_file')}</small>
                    </button>
                  </div>

                  <section class="remote-desktop-file-pane remote-desktop-file-pane-remote" aria-label={t('remote_desktop.remote_files')}>
                    <div class="remote-desktop-file-pane-head">
                      <div>
                        <span class="is-remote">{t('remote_desktop.remote_badge')}</span>
                        <strong>{machine.displayName}</strong>
                      </div>
                      <small>{supportsDirectoryTransfer
                        ? t('remote_desktop.remote_folder_ready')
                        : supportsPathHandleTransfer
                          ? t('remote_desktop.fetch_path')
                          : t('remote_desktop.file_destination_upgrade_hint')}</small>
                    </div>
                    <div
                      class="remote-desktop-file-path"
                      title={(supportsDirectoryTransfer ? destinationDirectory : fetchSourcePath) || undefined}
                    >
                      {supportsDirectoryTransfer
                        ? destinationDirectory || t('remote_desktop.choose_destination_folder')
                        : fetchSourcePath || t('remote_desktop.fetch_path')}
                    </div>
                    <div class="remote-desktop-remote-browser">
                      {renderRemoteBrowserContent()}
                    </div>
                  </section>
                </div>

                <section class="remote-desktop-transfer-queue" aria-label={t('remote_desktop.transfer_queue')}>
                  <div class="remote-desktop-transfer-queue-head">
                    <div>
                      <strong>{t('remote_desktop.transfer_queue')}</strong>
                      <span>{t('remote_desktop.transfer_queue_count', { count: transfers.length })}</span>
                    </div>
                    <button
                      type="button"
                      disabled={!hasFinishedTransfers}
                      onClick={clearCompletedTransfers}
                    >{t('remote_desktop.clear_completed_transfers')}</button>
                  </div>
                  {renderTransferList()}
                  {transferError && <span role="alert">{transferError}</span>}
                </section>
              </>
            )}
          </aside>
        )}

        <footer class="remote-desktop-footer" hidden={mobileTextOpen}>
          {/* Always on: the facts you read while judging whether the session is
              usable -- who is on it, over which link, at what resolution, frame
              rate, bitrate and loss, and for how long. The nerd toggle keeps the
              counters that only matter once something is already wrong. */}
          <div class="remote-desktop-connection-summary">
            <div class="remote-desktop-stats" aria-label={t('remote_desktop.diagnostics')}>
              <span class="remote-desktop-diagnostic-machine">{machine.displayName}</span>
              <span>{t(`remote_desktop.state.${snapshot.state}`)}</span>
              <span aria-live="polite" data-viewer-count={viewerCount}>{t('remote_desktop.viewers', { count: viewerCount })}</span>
              <span aria-live="polite" data-controller-count={controllerCount}>{t('remote_desktop.controllers', { count: controllerCount })}</span>
              <span>{t('remote_desktop.route', { route: snapshot.route ?? '—' })}</span>
              {selectedDisplay && <span>{selectedDisplay.width}×{selectedDisplay.height} · {Math.round(selectedDisplay.dpiScale * 100)}% DPI</span>}
              {snapshot.quality && (
                <>
                  <span>{snapshot.quality.width}×{snapshot.quality.height} · {snapshot.quality.fps.toFixed(0)} FPS</span>
                  <span title={t('remote_desktop.rtt_definition')} data-rtt-ms={snapshot.quality.rttMs.toFixed(0)}>{(snapshot.quality.bitrateBps / 1_000_000).toFixed(1)} Mbps · {snapshot.quality.rttMs.toFixed(0)} ms</span>
                  {(() => {
                    // The REAL encoder when the node says it (codec, software or
                    // hardware, encoder name, and why H.264 if the setting forced it);
                    // otherwise the older class-only text.
                    const actual = describeRemoteDesktopEncoder(snapshot.encoder, t);
                    if (actual) {
                      return (
                        <span data-encoder-codec={actual.codec}>
                          {actual.text}{actual.note ? ` · ${actual.note}` : ''}
                        </span>
                      );
                    }
                    return snapshot.quality.encoderClass
                      ? <span>{t('remote_desktop.encoder', { encoder: snapshot.quality.encoderClass })}</span>
                      : null;
                  })()}
                  {snapshot.quality.preset && (
                    <span>{t('remote_desktop.quality', { preset: snapshot.quality.preset })}</span>
                  )}
                  <span>{t('remote_desktop.dropped_frames', { count: snapshot.quality.droppedFrames })}</span>
                </>
              )}
              <span>{t('remote_desktop.duration', { seconds: Math.floor((snapshot.durationMs ?? 0) / 1000) })}</span>
              <span data-remote-desktop-traffic data-bytes-sent={snapshot.traffic?.bytesSent} data-bytes-received={snapshot.traffic?.bytesReceived} title={t('remote_desktop.traffic_definition')}>
                {snapshot.traffic ? t('remote_desktop.traffic_usage', {
                  sent: formatRemoteDesktopBytes(snapshot.traffic.bytesSent),
                  received: formatRemoteDesktopBytes(snapshot.traffic.bytesReceived),
                  total: formatRemoteDesktopBytes(addTrafficBytes(snapshot.traffic.bytesSent, snapshot.traffic.bytesReceived)),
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
              {snapshot.pointerMovesSent !== undefined && (
                <span>{t('remote_desktop.pointer_move_connection', {
                  calls: snapshot.pointerMoveCalls ?? 0,
                  sent: snapshot.pointerMovesSent,
                  mirrored: snapshot.pointerMovesMirrored ?? 0,
                  gate: snapshot.pointerMoveGateRejected ?? 0,
                  channel: snapshot.pointerMoveChannelUnavailable ?? 0,
                  backpressure: snapshot.pointerMoveBackpressureDrops ?? 0,
                  failed: snapshot.pointerMoveSendFailures ?? 0,
                })}</span>
              )}
              <span title={`window mouse ${pointerMoveIngressBySource['window-mouse']} · window pointer ${pointerMoveIngressBySource['window-pointer']} · stage mouse ${pointerMoveIngressBySource['stage-mouse']} · stage pointer ${pointerMoveIngressBySource['stage-pointer']}`}>
                {t('remote_desktop.pointer_move_browser', {
                  ingress: pointerMovesIngress,
                  accepted: pointerMovesSeen,
                  unmapped: pointerMovesUnmapped,
                  outside: pointerMovesOutside,
                })}
              </span>
              {inputBlockedHint() && (
                <span class="remote-desktop-input-blocked">{inputBlockedHint()}</span>
              )}
              <span>{t('remote_desktop.reconnects', { count: snapshot.reconnectCount ?? 0 })}</span>
              <span>{t('remote_desktop.capability', { version: snapshot.capabilityVersion ?? REMOTE_DESKTOP_CAPABILITY })}</span>
            </div>
          )}
        </footer>
        {remoteVoiceOpen && (
          <VoiceOverlay
            open={true}
            onClose={() => {
              setRemoteVoiceOpen(false);
              releaseCapturedInput();
            }}
            onSend={(value) => {
              setRemoteVoiceOpen(false);
              releaseCapturedInput();
              if (voiceSendFrameRef.current !== null) {
                cancelAnimationFrame(voiceSendFrameRef.current);
              }
              voiceSendFrameRef.current = requestAnimationFrame(() => {
                voiceSendFrameRef.current = null;
                submitMobileTextAndEnterRef.current(value);
              });
              return 'accepted';
            }}
            autoStartListening={true}
            projectKey={null}
            sessionLabel={machine.displayName}
          />
        )}
        {isKvmCapture && (
          <>
            <KvmAtxPopover
              open={kvmControls.atxMenuOpen}
              surfaceOperable={kvmDeviceControlsOperable}
              atxAllowedByDevice={aikvmCaps.aikvm && aikvmCaps.atx}
              atxTriggerRef={kvmControls.atxTriggerRef}
              atxState={kvmControls.atxState}
              atxBusy={kvmControls.atxBusy}
              atxError={kvmControls.atxError}
              atxConfirmAction={kvmControls.atxConfirmAction}
              setAtxConfirmAction={kvmControls.setAtxConfirmAction}
              onClose={() => { kvmControls.setAtxMenuOpen(false); kvmControls.setAtxConfirmAction(null); }}
              onRefresh={() => { void kvmControls.refreshAtx(); }}
              onRunAction={(action) => { void kvmControls.runAtxAction(action); }}
            />
            <KvmMsdDrawer
              open={kvmControls.msdDrawerOpen}
              isSurfaceVisible={isSurfaceVisible}
              inputActive={inputActive}
              mobileDevice={mobileDevice}
              displayName={machine.displayName}
              msdAllowedByDevice={aikvmCaps.aikvm && aikvmCaps.msd}
              surfaceOperable={kvmDeviceControlsOperable}
              msdState={kvmControls.msdState}
              msdBusy={kvmControls.msdBusy}
              msdError={kvmControls.msdError}
              msdErrorCode={kvmControls.msdErrorCode}
              msdUrlInput={kvmControls.msdUrlInput}
              setMsdUrlInput={kvmControls.setMsdUrlInput}
              msdImageNameInput={kvmControls.msdImageNameInput}
              setMsdImageNameInput={kvmControls.setMsdImageNameInput}
              setMsdError={kvmControls.setMsdError}
              localUpload={kvmControls.localUpload}
              onUploadLocalFile={(file) => { void kvmControls.startLocalMsdUpload(file); }}
              onCancelLocalUpload={kvmControls.cancelLocalMsdUpload}
              onRefresh={() => { void kvmControls.refreshMsd(); }}
              onClose={() => kvmControls.setMsdDrawerOpen(false)}
              onRunAction={(params) => { void kvmControls.runMsdAction(params); }}
            />
          </>
        )}
      </div>
  );

  if (embedded) return panelBody;

  // A window of its own is already the right size. Wrapping it in a draggable
  // 1200x760 panel meant every tear-off opened small inside an empty window and
  // had to be maximised by hand -- and a floating panel that fills its own
  // window can only be moved off its own edges.
  if (standalone) return panelBody;

  return (
    <FloatingPanel
      id={`remote-desktop-${machine.serverId}`}
      title={t('remote_desktop.title', { machine: machine.displayName })}
      onClose={stopAndClose}
      zIndex={zIndex ?? 10020}
      onFocus={onFocus}
      defaultW={1200}
      defaultH={760}
      minW={640}
      minH={420}
      enableMaximize
      isMaximized={desktopMaximized}
      onToggleMaximized={() => setDesktopMaximized((current) => !current)}
      className="remote-desktop-floating-shell"
      hideTitleBar
      dragHandleSelector=".remote-desktop-toolbar"
    >
      {panelBody}
    </FloatingPanel>
  );
}

export function RemoteDesktopPanel(props: RemoteDesktopPanelProps) {
  if (isAikvmOnlyMachine(props.machine)) {
    return (
      <KvmRemoteDesktopView
        machine={props.machine}
        ws={props.ws}
        standalone={props.standalone}
        embedded={props.embedded}
        active={props.active}
        visible={props.visible}
        inputActive={props.inputActive}
        onClose={props.onClose}
        onAuthorityLost={props.onAuthorityLost}
        zIndex={props.zIndex}
        onFocus={props.onFocus}
        quickData={props.quickData}
        onMobileKeyboardOpenChange={props.onMobileKeyboardOpenChange}
        menuBarHidden={props.menuBarHidden}
        onShowMenuBar={props.onShowMenuBar}
      />
    );
  }
  return <WebRtcRemoteDesktopPanel {...props} />;
}
