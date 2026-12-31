import {
  PC_APP_AUTO_UPDATE_STATE,
  type PcAppAutoUpdateProgress,
  type PcAppAutoUpdateState,
  type PcAppAutoUpdateStatus,
} from '@shared/pc-app-updater.js';
import type {
  LocalAutomationAction,
  LocalAutomationCommandResult,
  LocalAutomationConfig,
  LocalAutomationForegroundAppResult,
  LocalAutomationNotifySessionEvent,
  LocalAutomationPairIosWifiOptions,
  LocalAutomationPhoneKeywordRule,
  LocalAutomationProximityPairQrResult,
  LocalAutomationState,
} from '@shared/local-automation.js';
import type {
  GlobalVoiceDictationAck,
  GlobalVoiceDictationCommand,
  GlobalVoiceDictationEventEnvelope,
  GlobalVoiceEnginePreference,
  GlobalVoiceSendRequest,
  GlobalVoiceSendResult,
  PcAppActiveTargetIpcPayload,
} from '@shared/pc-voice-global.js';
import type {
  PcCaptureCapabilitiesQuery,
  PcCaptureDeliveryAck,
  PcCaptureDeliveryProgress,
  PcCaptureDeliveryRequest,
  PcCapturePermissionStatus,
  PcCaptureReadDeliveryFileRequest,
  PcCaptureReadDeliveryFileResult,
  PcCaptureTargetSession,
  PcCaptureTranslateCapabilities,
  PcScreenCaptureCommandResult,
  PcScreenCaptureConfig,
  PcScreenCaptureState,
} from '@shared/pc-screen-capture.js';

type CapacitorRuntime = {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
};

type UserAgentDataLike = {
  platform?: string;
};

type NavigatorLike = {
  platform?: string;
  userAgent?: string;
  maxTouchPoints?: number;
  userAgentData?: UserAgentDataLike;
};

type MatchMediaLike = (query: string) => { matches: boolean };

export type NativeHostScaleMode =
  | 'designed-for-ipad'
  | 'native-page-zoom'
  | 'native-1x'
  | 'legacy-css'
  | 'none';

export type NativeHostInfo = {
  isMacDesktop?: boolean;
  pageZoomApplied?: boolean;
  scaleMode?: NativeHostScaleMode;
};

export type PcAppMediaAccessStatus = 'not-determined' | 'granted' | 'denied' | 'restricted' | 'unknown';

export interface PcAppVoicePermissions {
  mic: PcAppMediaAccessStatus;
  speech: PcAppMediaAccessStatus | 'unavailable';
  platform: string;
  nativeSpeechAvailable: boolean;
}

/** True when PC App microphone permission is granted and speech is granted or unavailable on this OS. */
export function isPcAppVoicePermissionsGranted(
  perms?: Pick<PcAppVoicePermissions, 'mic' | 'speech'> | null,
): boolean {
  return Boolean(
    perms
    && perms.mic === 'granted'
    && (perms.speech === 'granted' || perms.speech === 'unavailable'),
  );
}

export type PcAppVoiceEvent =
  | { type: 'loading'; variant?: string }
  | { type: 'start' }
  | { type: 'level'; value: number }
  | { type: 'result'; text: string; isFinal: boolean }
  | { type: 'error'; code: string; target?: 'mic' | 'speech'; message?: string }
  | { type: 'end' };

export type PcAppSpeechModelChoice = 'system' | 'qwen3-0.6b' | 'qwen3-1.7b';

export interface PcAppSpeechModelStatus {
  selectedModel: PcAppSpeechModelChoice;
  activeBackend: PcAppSpeechModelChoice;
  state: 'idle' | 'downloading' | 'ready' | 'failed' | 'unsupported';
  progress: number;
  downloadedBytes: number;
  totalBytes: number;
  mlxSupported: boolean;
  error?: string;
  modelDir?: string;
}

export interface PcAppVoiceInputDevice {
  uid: string;
  name: string;
  transport: string;
  isDefault: boolean;
  isPhysical: boolean;
  clamshellClosed?: boolean;
}

export type PcAppRemoteVoiceModelChoice = 'qwen3-0.6b' | 'qwen3-1.7b';
export type PcAppRemoteVoiceModelLabel = 'Qwen3-ASR 0.6B' | 'Qwen3-ASR 1.7B';

export interface PcAppRemoteVoiceProviderInfo {
  deviceId: string;
  deviceName?: string;
  hostname?: string;
  localServerId?: string;
  model: PcAppRemoteVoiceModelChoice;
  modelLabel: PcAppRemoteVoiceModelLabel;
  ready: boolean;
  busy: boolean;
}

export type PcAppRemoteVoiceEvent =
  | { type: 'provider.info'; info: PcAppRemoteVoiceProviderInfo | null }
  | { type: 'voice.session.ready'; sessionId: string }
  | { type: 'voice.session.result'; sessionId: string; text: string; isFinal: boolean }
  | { type: 'voice.session.end'; sessionId: string }
  | { type: 'voice.session.error'; sessionId: string; code: string };

export interface PcAppDownloadsBridge {
  pickSaveFile?: (options?: { suggestedName?: string }) => Promise<
    | { canceled: true }
    | { canceled: false; handleId: string; name: string }
  >;
  openWriter?: (options: { handleId: string; keepExistingData?: boolean }) => Promise<{ writerId: string }>;
  writeChunk?: (options: { writerId: string; chunk: Uint8Array | ArrayBuffer }) => Promise<{ bytesWritten: number; position: number }>;
  seekWriter?: (options: { writerId: string; position: number }) => Promise<void>;
  truncateWriter?: (options: { writerId: string; size: number }) => Promise<void>;
  closeWriter?: (options: { writerId: string }) => Promise<void>;
  abortWriter?: (options: { writerId: string }) => Promise<void>;
  getFileSize?: (options: { handleId: string }) => Promise<{ size: number; name: string }>;
  revealFile?: (options: { handleId: string }) => Promise<boolean>;
}

export {
  PC_APP_AUTO_UPDATE_STATE,
  type PcAppAutoUpdateProgress,
  type PcAppAutoUpdateState,
  type PcAppAutoUpdateStatus,
};

export interface PcAppUpdaterBridge {
  getStatus?: () => Promise<PcAppAutoUpdateStatus>;
  checkForUpdates?: () => Promise<PcAppAutoUpdateStatus>;
  downloadUpdate?: () => Promise<PcAppAutoUpdateStatus>;
  quitAndInstall?: () => Promise<boolean>;
  subscribe?: (listener: (status: PcAppAutoUpdateStatus) => void) => () => void;
}

export interface PcAppClipboardBridge {
  writeText?: (text: string) => Promise<boolean>;
  readText?: () => Promise<string | null>;
}

export interface PcAppPasskeyAuthResult {
  ok: boolean;
  nonce?: string;
  userId?: string;
  error?: string;
}

export interface PcAppAuthBridge {
  startPasskeyAuth?: (options?: {
    action?: 'login' | 'register';
    displayName?: string;
    deviceName?: string;
  }) => Promise<PcAppPasskeyAuthResult>;
  cancelPasskeyAuth?: () => Promise<boolean>;
}

export interface PcAppLocalTunnelBridge {
  open?: (options: { wsUrl: string; preferredPorts?: number[] }) => Promise<{ tunnelId: string; localPort: number; localUrl?: string }>;
  close?: (options: { tunnelId: string }) => Promise<boolean>;
  closeAll?: () => Promise<boolean>;
  navigate?: (options: { tunnelId: string; delta: -1 | 1 }) => Promise<boolean>;
  subscribeClosed?: (listener: (event: { tunnelId: string; reason?: string }) => void) => () => void;
}

export type PcAppLocalNodeInstallErrorCode =
  | 'untrusted_origin'
  | 'not_authenticated'
  | 'unsupported_platform'
  | 'mint_failed'
  | 'download_failed'
  | 'admin_required'
  | 'elevation_declined'
  | 'install_failed'
  | 'in_flight';

export interface PcAppLocalNodeStatus {
  currentOrigin: string | null;
  nodeId: string | null;
  identityServerOrigin: string | null;
  boundToDifferentServer: boolean;
  localBoundServerId: string | null;
  canInstallThisComputer: boolean;
  installing: boolean;
  changeReason?: 'bind';
}

export type PcAppLocalNodeInstallResult =
  | { ok: true; nodeId: string | null; localBoundServerId: string | null }
  | { ok: false; errorCode: PcAppLocalNodeInstallErrorCode };

export interface PcAppLocalNodeBridge {
  getStatus?: () => Promise<PcAppLocalNodeStatus>;
  installThisComputer?: () => Promise<PcAppLocalNodeInstallResult>;
  onChanged?: (listener: (status: PcAppLocalNodeStatus) => void) => () => void;
}

export interface PcAppLocalAutomationBridge {
  getState?: () => Promise<LocalAutomationState>;
  updateConfig?: (config: LocalAutomationConfig) => Promise<LocalAutomationCommandResult>;
  upsertRule?: (rule: LocalAutomationPhoneKeywordRule) => Promise<LocalAutomationCommandResult>;
  deleteRule?: (ruleId: string) => Promise<LocalAutomationCommandResult>;
  refreshDevices?: () => Promise<LocalAutomationCommandResult>;
  setProximityUnlockEnabled?: (enabled: boolean) => Promise<LocalAutomationCommandResult>;
  getProximityPairQr?: () => Promise<LocalAutomationProximityPairQrResult>;
  clearProximityPairSecret?: () => Promise<LocalAutomationCommandResult>;
  openBluetoothSettings?: () => Promise<{ ok: boolean; error?: string }>;
  testAction?: (actions: LocalAutomationAction[]) => Promise<LocalAutomationCommandResult>;
  pairIosWifi?: (options?: LocalAutomationPairIosWifiOptions) => Promise<LocalAutomationCommandResult>;
  getPhoneForegroundApp?: (deviceId: string) => Promise<LocalAutomationForegroundAppResult>;
  onChanged?: (listener: (state: LocalAutomationState) => void) => () => void;
  onNotifySession?: (listener: (payload: LocalAutomationNotifySessionEvent) => void) => () => void;
}

export interface PcAppDeepLinkBridge {
  consumeLaunchUrl?: () => Promise<string | null>;
  ack?: (rawUrl: string) => Promise<unknown> | unknown;
  subscribe?: (listener: (rawUrl: string) => void) => () => void;
}

export type PcAppWebBundleState =
  | 'idle'
  | 'checking'
  | 'downloading'
  | 'downloaded'
  | 'up_to_date'
  | 'unavailable'
  | 'error';

export interface PcAppWebBundleStatus {
  state: PcAppWebBundleState;
  origin: string | null;
  version: number | null;
  activeVersion: number | null;
  pendingVersion: number | null;
  buildTime: string | null;
  error: string | null;
}

export interface PcAppWebBundleBridge {
  getStatus?: () => Promise<PcAppWebBundleStatus>;
  check?: () => Promise<PcAppWebBundleStatus>;
  applyAndReload?: (options?: { bypassActiveIfNoPending?: boolean }) => Promise<{ ok: boolean }>;
  subscribe?: (listener: (status: PcAppWebBundleStatus) => void) => () => void;
}

export interface PcAppShortcutsBridge {
  setRecording?: (recording: boolean) => Promise<boolean | void> | void;
  setRemoteDesktopCapture?: (active: boolean) => Promise<boolean | void> | void;
}

export interface PcAppScreenCaptureBridge {
  getState?: () => Promise<PcScreenCaptureState>;
  updateConfig?: (config: Partial<PcScreenCaptureConfig>) => Promise<PcScreenCaptureCommandResult>;
  startScreenshot?: () => Promise<PcScreenCaptureCommandResult>;
  startRecording?: () => Promise<PcScreenCaptureCommandResult>;
  stopRecording?: () => Promise<PcScreenCaptureCommandResult>;
  checkPermission?: () => Promise<PcCapturePermissionStatus>;
  openPermissionSettings?: () => Promise<boolean>;
  syncTargetSessions?: (sessions: PcCaptureTargetSession[]) => Promise<boolean | void> | void;
  getCapabilities?: (query?: PcCaptureCapabilitiesQuery) => Promise<PcCaptureTranslateCapabilities>;
  readDeliveryFile?: (request: PcCaptureReadDeliveryFileRequest) => Promise<PcCaptureReadDeliveryFileResult>;
  reportDeliveryProgress?: (progress: PcCaptureDeliveryProgress) => Promise<boolean | void> | void;
  ackDelivery?: (ack: PcCaptureDeliveryAck) => Promise<boolean | void> | void;
  onDeliverCapture?: (listener: (request: PcCaptureDeliveryRequest) => void) => () => void;
  onChanged?: (listener: (state: PcScreenCaptureState) => void) => () => void;
}

export interface PcAppBridge {
  platform?: string;
  statusTickerSupported?: boolean;
  isElectron?: boolean;
  appVersion?: string;
  downloads?: PcAppDownloadsBridge;
  updater?: PcAppUpdaterBridge;
  clipboard?: PcAppClipboardBridge;
  auth?: PcAppAuthBridge;
  localTunnel?: PcAppLocalTunnelBridge;
  localNode?: PcAppLocalNodeBridge;
  localAutomation?: PcAppLocalAutomationBridge;
  screenCapture?: PcAppScreenCaptureBridge;
  webBundle?: PcAppWebBundleBridge;
  deepLink?: PcAppDeepLinkBridge;
  shortcuts?: PcAppShortcutsBridge;
  voice?: {
    isNativeSpeechSupported?: () => boolean;
    getPermissions?: () => Promise<PcAppVoicePermissions>;
    requestPermissions?: () => Promise<PcAppVoicePermissions>;
    openPrivacySettings?: (target: 'microphone' | 'speech') => Promise<boolean>;
    startListening?: (options?: { locale?: string; initialPcmBase64?: string; finalizeOnly?: boolean; hotwords?: string[]; fallbackReason?: string }) => Promise<{ ok: boolean; error?: string; target?: 'mic' | 'speech' }>;
    supportsPcmFinalize?: boolean;
    supportsSystemPcmFinalize?: boolean;
    finalizePcmListening?: (options: { locale?: string; pcmBase64: string; hotwords?: string[]; fallbackReason?: string }) => Promise<{ ok: boolean; error?: string; target?: 'mic' | 'speech' }>;
    stopListening?: (options?: { abort?: boolean }) => Promise<void>;
    getSpeechModel?: () => Promise<PcAppSpeechModelChoice>;
    setSpeechModel?: (model: PcAppSpeechModelChoice) => Promise<PcAppSpeechModelStatus>;
    getSpeechModelStatus?: () => Promise<PcAppSpeechModelStatus>;
    getInputDevices?: () => Promise<PcAppVoiceInputDevice[]>;
    getInputDevice?: () => Promise<string>;
    setInputDevice?: (uid: string) => Promise<string>;
    getSelectedInputDevice?: () => Promise<string>;
    setSelectedInputDevice?: (uid: string) => Promise<string>;
    subscribe?: (listener: (event: PcAppVoiceEvent) => void) => () => void;
    getRemoteProviderInfo?: () => Promise<PcAppRemoteVoiceProviderInfo | null>;
    startRemoteSession?: (options: { sessionId: string; locale?: string; hotwords?: string[] }) => Promise<{ ok: boolean; error?: string }>;
    pushRemotePcm?: (options: { sessionId: string; pcmBase64: string }) => Promise<{ ok: boolean; error?: string }>;
    stopRemoteSession?: (options: { sessionId: string; abort?: boolean }) => Promise<{ ok: boolean; error?: string }>;
    subscribeRemoteEvents?: (listener: (event: PcAppRemoteVoiceEvent) => void) => () => void;
    setActiveTarget?: (target: PcAppActiveTargetIpcPayload) => Promise<boolean> | void;
    subscribeSendToActive?: (listener: (payload: GlobalVoiceSendRequest) => void) => () => void;
    ackSendToActive?: (requestId: string, result: GlobalVoiceSendResult) => Promise<boolean> | void;
    setEnginePreference?: (preference: GlobalVoiceEnginePreference) => Promise<boolean> | void;
    subscribeGlobalDictationCommand?: (listener: (command: GlobalVoiceDictationCommand) => void) => () => void;
    sendGlobalDictationEvent?: (envelope: GlobalVoiceDictationEventEnvelope) => Promise<boolean> | void;
    ackGlobalDictation?: (ack: GlobalVoiceDictationAck) => Promise<boolean> | void;
  };
}

export type NativePlatformEnvironment = {
  capacitor?: CapacitorRuntime | null;
  navigator?: NavigatorLike | null;
  matchMedia?: MatchMediaLike | null;
  innerWidth?: number;
  nativeHost?: NativeHostInfo | null;
  pcApp?: PcAppBridge | null;
};

export const NATIVE_HOST_EVENT = 'imcodes:native-host';
export const IOS_MAC_DESKTOP_CLASS = 'native-mac-desktop';
export const IOS_MAC_TEXT_SCALE_CLASS = 'native-ios-mac';
export const IOS_MAC_TERMINAL_FONT_SIZE = 15;

export function readNativePlatformEnvironment(): NativePlatformEnvironment {
  const runtime = globalThis as typeof globalThis & {
    Capacitor?: CapacitorRuntime;
    __IMCODES_NATIVE_HOST__?: NativeHostInfo;
    __IMCODES_PC_APP__?: PcAppBridge;
  };
  return {
    capacitor: runtime.Capacitor,
    navigator: globalThis.navigator,
    matchMedia: typeof globalThis.matchMedia === 'function'
      ? globalThis.matchMedia.bind(globalThis)
      : undefined,
    innerWidth: globalThis.innerWidth,
    nativeHost: runtime.__IMCODES_NATIVE_HOST__,
    pcApp: runtime.__IMCODES_PC_APP__,
  };
}

/** Returns the Electron PC App preload bridge when running inside IM.codes desktop shell. */
export function getPcAppBridge(env: NativePlatformEnvironment = readNativePlatformEnvironment()): PcAppBridge | null {
  const bridge = env.pcApp;
  if (!bridge || typeof bridge !== 'object') return null;
  if (
    bridge.isElectron !== true
    && typeof bridge.voice !== 'object'
    && typeof bridge.downloads !== 'object'
    && typeof bridge.updater !== 'object'
    && typeof bridge.clipboard !== 'object'
    && typeof bridge.deepLink !== 'object'
    && typeof bridge.screenCapture !== 'object'
  ) return null;
  return bridge;
}

/**
 * Returns the PC App screen-capture bridge from either `__IMCODES_PC_APP__.screenCapture`
 * or `window.imcodesPcApp.screenCapture` (null in browsers and mobile WebViews).
 */
export function getPcAppScreenCaptureBridge(
  env: NativePlatformEnvironment = readNativePlatformEnvironment(),
): PcAppScreenCaptureBridge | null {
  const fromPcApp = getPcAppBridge(env)?.screenCapture;
  if (fromPcApp && typeof fromPcApp === 'object') return fromPcApp;
  if (env.pcApp !== undefined) return null;
  const runtime = globalThis as typeof globalThis & {
    imcodesPcApp?: { screenCapture?: PcAppScreenCaptureBridge };
  };
  const fallback = runtime.imcodesPcApp?.screenCapture;
  return fallback && typeof fallback === 'object' ? fallback : null;
}

/**
 * Returns true when running inside the Electron PC App desktop shell (`apps/pc-app`),
 * independent of Capacitor iOS/Mac Catalyst detection.
 */
export function isPcAppDesktop(env: NativePlatformEnvironment = readNativePlatformEnvironment()): boolean {
  return getPcAppBridge(env) !== null;
}

/**
 * Returns true ONLY when the PC App desktop host supports the native desktop
 * task status ticker (`darwin` menu bar Tray or `win32` floating status pill).
 * Linux and legacy/capability-less bridges keep only standard Global Voice sync.
 */
export function isPcAppStatusTickerSupported(
  env: NativePlatformEnvironment = readNativePlatformEnvironment(),
): boolean {
  const bridge = getPcAppBridge(env);
  if (!bridge) return false;
  if (bridge.statusTickerSupported === true) return true;
  if (bridge.statusTickerSupported === false) return false;
  return bridge.platform === 'darwin' || bridge.platform === 'win32';
}

/**
 * Returns true ONLY when running inside an Electron PC App shell whose preload bridge
 * predates native `downloads.revealFile` or `updater.quitAndInstall`.
 * Never returns true in normal web browsers or Capacitor mobile apps.
 */
export function isPcAppShellOutdated(env: NativePlatformEnvironment = readNativePlatformEnvironment()): boolean {
  if (getNativePlatform(env) !== null) return false;
  const bridge = getPcAppBridge(env);
  const inElectron = bridge !== null || /\bElectron\//i.test(env.navigator?.userAgent ?? '');
  if (!inElectron) return false;
  return typeof bridge?.downloads?.revealFile !== 'function'
    || typeof bridge?.updater?.quitAndInstall !== 'function';
}

/**
 * Returns true when running inside an Electron PC App shell whose native OS speech
 * bridge is active (macOS Swift SFSpeechRecognizer). Windows `pc-app` returns false so
 * it retains the standard VoiceOverlay fallback instead of routing to inline dictation.
 */
export function isPcAppInlineVoiceSupported(
  env: NativePlatformEnvironment = readNativePlatformEnvironment(),
): boolean {
  return getPcAppBridge(env)?.voice?.isNativeSpeechSupported?.() === true;
}

function getNativePlatform(env: NativePlatformEnvironment): string | null {
  const capacitor = env.capacitor;
  if (capacitor?.isNativePlatform?.() !== true) return null;
  const platform = capacitor.getPlatform?.();
  return typeof platform === 'string' && platform.length > 0 ? platform : null;
}

/**
 * Detects whether the Capacitor iOS bundle is running on macOS
 * ("Designed for iPad" / Mac Catalyst) rather than on a real iPhone/iPad.
 */
export function isNativeMacDesktop(env: NativePlatformEnvironment = readNativePlatformEnvironment()): boolean {
  if (getNativePlatform(env) !== 'ios') return false;

  if (typeof env.nativeHost?.isMacDesktop === 'boolean') {
    return env.nativeHost.isMacDesktop;
  }

  const navigatorLike = env.navigator;
  const maxTouchPoints = navigatorLike?.maxTouchPoints ?? 0;
  // Real iPhones and iPads expose multi-touch (>= 2 points), including iPads with a trackpad.
  if (maxTouchPoints > 1) return false;

  const platformMarker = [
    navigatorLike?.platform,
    navigatorLike?.userAgentData?.platform,
  ].filter(Boolean).join(' ').toLowerCase();
  if (platformMarker.includes('mac')) return true;

  const userAgent = navigatorLike?.userAgent ?? '';
  // Note: real iPhone/iPad UAs contain "like Mac OS X", so only match Mac UA without Apple mobile tokens.
  if (/Macintosh|Mac OS X/i.test(userAgent) && !/iPhone|iPad|iPod/i.test(userAgent)) {
    return true;
  }

  const hasDesktopPointer = env.matchMedia?.('(hover: hover) and (pointer: fine)').matches === true;
  if (!hasDesktopPointer) return false;
  return maxTouchPoints <= 1 || !/iPhone|iPod/i.test(userAgent);
}

/**
 * Returns true when running inside a Designed-for-iPad macOS native shell (both older OTA shells
 * lacking `__IMCODES_NATIVE_HOST__` and newer native shells reporting `scaleMode: 'designed-for-ipad'`),
 * excluding Mac Catalyst (`native-1x`) and intermediate shells that already applied native `pageZoom`.
 */
export function isDesignedForIpadMac(env: NativePlatformEnvironment = readNativePlatformEnvironment()): boolean {
  if (!isNativeMacDesktop(env)) return false;
  const host = env.nativeHost;
  if (host?.scaleMode === 'designed-for-ipad' || host?.scaleMode === 'legacy-css') return true;
  if (host?.scaleMode === 'native-1x' || host?.scaleMode === 'native-page-zoom' || host?.scaleMode === 'none') {
    return false;
  }
  if (host?.pageZoomApplied === true) return false;
  // An explicit Catalyst signal (`{ isMacDesktop: true, pageZoomApplied: false, scaleMode: 'native-1x' }`)
  // or legacy boolean signal without designed-for-ipad scaleMode renders at 1:1 desktop scale.
  if (typeof host?.isMacDesktop === 'boolean' && typeof host?.pageZoomApplied === 'boolean') {
    return false;
  }
  return true;
}

/**
 * Detects whether the current environment is a mobile phone (iPhone, iPod, Android phone),
 * excluding desktop browsers, Electron PC App, Mac Catalyst, Designed-for-iPad Mac,
 * iPad, and wide Android tablets.
 */
export function isMobilePhone(env: NativePlatformEnvironment = readNativePlatformEnvironment()): boolean {
  if (isNativeMacDesktop(env) || isPcAppDesktop(env)) return false;

  const navigatorLike = env.navigator;
  const ua = navigatorLike?.userAgent ?? '';
  const platform = [
    navigatorLike?.platform,
    navigatorLike?.userAgentData?.platform,
  ].filter(Boolean).join(' ');

  // iPads (both mobile Safari UA and desktop-mode iPadOS UA with 'iPad' platform) are tablets, not phones.
  if (/\biPad\b/i.test(ua) || /\biPad\b/i.test(platform)) {
    return false;
  }

  // iPhones and iPods are always mobile phones (both native Capacitor and mobile browsers).
  if (/\b(iPhone|iPod)\b/i.test(ua) || /\b(iPhone|iPod)\b/i.test(platform)) {
    return true;
  }

  // iPadOS desktop mode: exposes Macintosh / MacIntel with multi-touch (> 1) without iPhone/iPod tokens.
  const maxTouchPoints = navigatorLike?.maxTouchPoints ?? 0;
  if (maxTouchPoints > 1 && (/Macintosh|Mac OS X/i.test(ua) || /MacIntel|Mac/i.test(platform))) {
    return false;
  }

  // Explicit Tablet token in UA or platform (must take precedence before Mobile or width fallbacks).
  if (/\bTablet\b/i.test(ua) || /\bTablet\b/i.test(platform)) {
    return false;
  }

  const nativePlatform = getNativePlatform(env);

  // Android phone handling (both native Capacitor and mobile browsers):
  if (nativePlatform === 'android' || /\bAndroid\b/i.test(ua)) {
    if (/\bMobile\b/i.test(ua)) return true;
    if (typeof env.innerWidth === 'number' && env.innerWidth > 0) {
      return env.innerWidth < 768;
    }
    return nativePlatform === 'android';
  }

  // Capacitor iOS fallback when UA lacks explicit iPhone/iPad tokens (e.g. synthetic test env):
  if (nativePlatform === 'ios') {
    if (typeof env.innerWidth === 'number' && env.innerWidth > 0) {
      return env.innerWidth < 768;
    }
    return false;
  }

  // Other mobile phone web browsers (e.g. Windows Phone, etc.)
  return /\bMobile\b/i.test(ua);
}

/**
 * Returns true when running inside the Capacitor Android app or an Android browser,
 * so Android-specific upload options (camera capture, system gallery picker, file chooser)
 * can be surfaced without altering iOS or desktop upload controls.
 */
export function isAndroidDevice(env: NativePlatformEnvironment = readNativePlatformEnvironment()): boolean {
  if (isNativeMacDesktop(env) || isPcAppDesktop(env)) return false;

  const nativePlatform = getNativePlatform(env);
  if (nativePlatform === 'android') return true;
  if (nativePlatform !== null) return false;

  const navigatorLike = env.navigator;
  const ua = navigatorLike?.userAgent ?? '';
  const platform = [
    navigatorLike?.platform,
    navigatorLike?.userAgentData?.platform,
  ].filter(Boolean).join(' ');
  if (/\b(iPhone|iPad|iPod)\b/i.test(ua) || /\b(iPhone|iPad|iPod)\b/i.test(platform)) {
    return false;
  }
  return /\bAndroid\b/i.test(ua) || /\bAndroid\b/i.test(platform);
}

/**
 * Returns true on constrained native mobile runtimes (iPhone, iPad, Android via Capacitor,
 * or synthetic `data-native-platform="ios"|"android"`), excluding desktop browsers,
 * Electron PC App, and macOS Designed-for-iPad / Mac Catalyst shells.
 */
export function isConstrainedMobileRuntime(
  env: NativePlatformEnvironment = readNativePlatformEnvironment(),
  root: HTMLElement | undefined = globalThis.document?.documentElement,
): boolean {
  if (isNativeMacDesktop(env) || isPcAppDesktop(env)) return false;
  if (root?.classList?.contains(IOS_MAC_DESKTOP_CLASS)) return false;
  const nativePlatform = getNativePlatform(env);
  if (nativePlatform === 'ios' || nativePlatform === 'android') return true;
  const attrPlatform = root?.getAttribute?.('data-native-platform');
  return attrPlatform === 'ios' || attrPlatform === 'android';
}

/**
 * Legacy chat-only text inflation (`html.native-ios-mac`) is disabled in favor of uniform
 * whole-page CSS zoom via `ui-scale.ts`.
 */
export function shouldUseIosMacTextScale(_env: NativePlatformEnvironment = readNativePlatformEnvironment()): boolean {
  return false;
}

export function applyNativePlatformClasses(
  root: HTMLElement | undefined = globalThis.document?.documentElement,
  env: NativePlatformEnvironment = readNativePlatformEnvironment(),
): void {
  if (!root) return;
  const platform = getNativePlatform(env);
  if (platform) root.dataset.nativePlatform = platform;
  else delete root.dataset.nativePlatform;
  root.classList.toggle(IOS_MAC_DESKTOP_CLASS, isNativeMacDesktop(env));
  root.classList.toggle(IOS_MAC_TEXT_SCALE_CLASS, shouldUseIosMacTextScale(env));
}

/**
 * Signal the native iOS resume-snapshot cover that the active route has
 * committed real visible content (never an empty loading shell).
 */
export function markFirstContentReady(): void {
  if (typeof window === 'undefined') return;
  (window as Window & { __imcodesFirstContentReady?: boolean }).__imcodesFirstContentReady = true;
}
