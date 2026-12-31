/**
 * Push notification registration for Capacitor apps.
 *
 * iOS uses APNs and Android withFcm uses FCM, both through the Capacitor push
 * plugin. Android withoutFcm is a deliberately pure build and returns before
 * importing or registering any native push plugin.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const isNative = (): boolean => typeof (globalThis as any).Capacitor?.isNativePlatform === 'function' && (globalThis as any).Capacitor.isNativePlatform();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const getPlatform = (): string => (globalThis as any).Capacitor?.getPlatform?.() ?? 'unknown';

import {
  LIVE_ACTIVITY_MAX_FENCED_OP_IDS,
  LIVE_ACTIVITY_REGISTER_PATH,
  LIVE_ACTIVITY_TOKEN_KIND_PUSH_TO_START,
  LIVE_ACTIVITY_TOKEN_KIND_UPDATE,
  LIVE_ACTIVITY_UNREGISTER_PATH,
  PUSH_DATA_ASK_TS_FIELD,
  PUSH_DATA_NON_BLOCKING_FIELD,
  PUSH_DATA_QUESTION_EVENT_ID_FIELD,
  PUSH_DATA_QUESTION_EVENT_ID_HASH_FIELD,
  PUSH_DATA_TYPE_ASK_QUESTION,
  PUSH_PLATFORM_IOS,
  PUSH_PLATFORM_ANDROID_FCM,
  DEFAULT_PUSH_NOTIFICATION_TYPES,
  DEFAULT_PUSH_ENABLED_SERVER_IDS,
  isLiveActivityFenceConfirmed,
  isPushNotificationType,
  isValidLiveActivityToken,
  sanitizePushEnabledServerIds,
  type LiveActivityTokenKind,
  type PushPlatform,
  type PushNotificationType,
} from '@shared/push-notifications.js';
import { matchesAskQuestionIdentity } from '@shared/ask-answer.js';
import { isCodexAsyncQuestionId } from '@shared/codex-user-input.js';
import { emitSecurityAlertFromNativePush } from './security-alert-events.js';

export type AndroidBackgroundPushConnectionState =
  | 'disabled'
  | 'stopped'
  | 'connecting'
  | 'connected'
  | 'waiting_network'
  | 'auth_error';

export interface AndroidBackgroundPushStatus {
  supported: boolean;
  hasFcm: boolean;
  enabled: boolean;
  running: boolean;
  connectionState: AndroidBackgroundPushConnectionState;
  notificationsGranted: boolean;
  batteryOptimizationIgnored: boolean;
}

interface BackgroundPushPluginContract {
  getStatus(): Promise<AndroidBackgroundPushStatus>;
  requestNotificationPermission(): Promise<{ supported: boolean; granted: boolean }>;
  requestIgnoreBatteryOptimizations(): Promise<{ supported: boolean; granted: boolean }>;
  start(options: {
    serverUrl: string;
    apiKey: string;
    statusTitle?: string;
    statusText?: string;
  }): Promise<{ supported: boolean; started: boolean }>;
  stop(): Promise<{ supported: boolean; stopped: boolean }>;
  consumePendingNotification(): Promise<{ notification: { serverId?: string; session?: string } | null }>;
  addListener(
    eventName: 'backgroundPushActionPerformed' | 'backgroundPushStateChanged',
    listener: (payload: Record<string, unknown>) => void,
  ): Promise<{ remove?: () => Promise<void> }>;
}

interface PushReplyAuthPluginContract {
  syncAuth(options: { serverUrl: string; apiKey: string; userId: string }): Promise<{ ok?: boolean }>;
  clearAuth(): Promise<{ ok?: boolean }>;
}

function getPushReplyAuthPlugin(): PushReplyAuthPluginContract | null {
  if (!isNative()) return null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const cap = (globalThis as any).Capacitor;
  const plugin = cap?.Plugins?.PushReplyAuth;
  if (plugin && typeof plugin.syncAuth === 'function' && typeof plugin.clearAuth === 'function') {
    return plugin as PushReplyAuthPluginContract;
  }
  return null;
}

export async function syncNativePushReplyAuth(apiKey: string, serverUrl: string, userId?: string | null): Promise<void> {
  const plugin = getPushReplyAuthPlugin();
  if (!plugin) return;
  const trimmedKey = apiKey.trim();
  const normalizedUrl = serverUrl.trim().replace(/\/+$/, '');
  if (!trimmedKey || !normalizedUrl) {
    await raceWithTimeout(plugin.clearAuth().catch(() => undefined), 2_500, () => undefined);
    return;
  }
  const resolvedUserId = userId?.trim() || (await getActiveAccountId(normalizedUrl).catch(() => null))?.trim() || '';
  if (!resolvedUserId) {
    await raceWithTimeout(plugin.clearAuth().catch(() => undefined), 2_500, () => undefined);
    return;
  }
  await raceWithTimeout(
    plugin.syncAuth({ serverUrl: normalizedUrl, apiKey: trimmedKey, userId: resolvedUserId }).catch(() => undefined),
    2_500,
    () => undefined,
  );
}

export async function clearNativePushReplyAuth(): Promise<void> {
  const plugin = getPushReplyAuthPlugin();
  if (!plugin) return;
  await raceWithTimeout(plugin.clearAuth().catch(() => undefined), 2_500, () => undefined);
}

export const ANDROID_BG_PUSH_ENABLED_KEY = 'imcodes.android_background_push_enabled';

let pushSupported = false;
let resetBadgePromise: Promise<void> | null = null;
let lastBadgeResetAt = 0;
let activeAndroidBgAuth: { apiKey: string; serverUrl: string } | null = null;
let androidBgAuthGeneration = 0;
let nativePushGeneration = 0;
let apnsFcmListenerHandles: Array<{ remove?: () => Promise<void> }> = [];
const DEFAULT_LIVE_ACTIVITY_SYNC_TIMEOUT_MS = 5000;
let liveActivitySyncTimeoutMs = DEFAULT_LIVE_ACTIVITY_SYNC_TIMEOUT_MS;
let liveActivityTokenDispose: (() => void) | null = null;
let activeLiveActivityLocaleResync: (() => Promise<void>) | null = null;
let liveActivitySyncQueue: Promise<void> = Promise.resolve();
const liveActivityInFlightControllers = new Set<AbortController>();
const pushRegisterInFlightControllers = new Set<AbortController>();
let androidBgLifecycleQueue: Promise<void> = Promise.resolve();
let androidBgListenersMounted = false;
let lastAndroidBgStatus: AndroidBackgroundPushStatus | null = null;
const androidBgStatusListeners = new Set<(status: AndroidBackgroundPushStatus | null) => void>();

// Expose badge-reset to native layer (AppDelegate calls via evaluateJavaScript on app foreground).
// Uses apiFetch which prepends baseUrl and includes Bearer token — relative URLs fail in Capacitor.
import { apiFetch } from './api.js';
import { getActiveAccountId } from './biometric-auth-v3.js';
import { raceWithTimeout } from './util/async-timeout.js';
import { ACTIVE_TIMELINE_REFRESH_EVENT } from './hooks/useTimeline.js';
import {
  clearLiveActivityFencedTargets,
  clearRegisteredLiveActivityTarget,
  clearRegisteredPushTarget,
  getRegisteredLiveActivityTargets,
  getRegisteredPushTargets,
  markLiveActivityRegisterAttemptSettled,
  markLiveActivityRegisterAttemptStarted,
  recordRegisteredPushTarget,
  resetPushTokenRegistryForTests,
  runWithPushTargetLock,
  trackInFlightPushRegistration,
  waitForInFlightPushRegistrations,
} from './push-token-registry.js';
import {
  getNativeProLiveActivityPushTokens,
  hasNativeProPlugin,
  resolveAppPreferredLiveActivityLocale,
  subscribeNativeProLiveActivityToken,
  syncNativeProPreferredLocale,
  type NormalizedNativeProLiveActivityTokens,
} from './pro-extension.js';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(window as any).__imcodesResetBadge = () => {
  void resetPushBadge(true);
};

export async function resetPushBadge(force = false): Promise<void> {
  if (!isNative()) return;
  const now = Date.now();
  if (!force && now - lastBadgeResetAt < 3_000) return;
  if (resetBadgePromise) return resetBadgePromise;
  resetBadgePromise = apiFetch('/api/push/badge-reset', { method: 'POST' })
    .then(() => {
      lastBadgeResetAt = Date.now();
    })
    .catch(() => {})
    .finally(() => {
      resetBadgePromise = null;
    });
  return resetBadgePromise;
}

import {
  attachNativePersonalAssistantLifecycleListeners,
  clearNativePersonalAssistantAuth,
  configureNativePersonalAssistantAuth,
  detachNativePersonalAssistantLifecycleListeners,
  syncNativePersonalAssistantDevice,
} from './mobile-assistant-bridge.js';

export async function initPushNotifications(
  apiKey: string,
  cfWorkerUrl: string,
  userId?: string | null,
): Promise<void> {
  if (!isNative()) return;

  const initGen = ++nativePushGeneration;
  const normalizedUrl = cfWorkerUrl.replace(/\/+$/, '');
  const cleanUserId = typeof userId === 'string' && userId.trim() ? userId.trim() : null;
  await syncNativePushReplyAuth(apiKey, cfWorkerUrl, userId);
  if (initGen !== nativePushGeneration) return;
  if (cleanUserId) {
    await configureNativePersonalAssistantAuth({ serverOrigin: cfWorkerUrl, userId: cleanUserId, apiKey });
    if (initGen !== nativePushGeneration) return;
  }
  attachNativePersonalAssistantLifecycleListeners();

  const platform = getPlatform();
  let seedPushToken: string | undefined;
  const expectedPushPlatform: PushPlatform | null = platform === 'ios'
    ? PUSH_PLATFORM_IOS
    : (platform === 'android' && isFcmBuild() ? PUSH_PLATFORM_ANDROID_FCM : null);
  if (cleanUserId && expectedPushPlatform) {
    const confirmedTargets = await getRegisteredPushTargets(normalizedUrl, cleanUserId, { includePending: false })
      .catch(() => []);
    if (initGen !== nativePushGeneration) return;
    const latest = confirmedTargets
      .filter((t) => (
        t.confirmed === true
        && t.cleanupKind !== 'history'
        && t.platform === expectedPushPlatform
        && t.userId === cleanUserId
        && typeof t.token === 'string'
        && t.token.trim().length > 0
      ))
      .sort((a, b) => (
        (b.lastConfirmedSeq ?? 0) - (a.lastConfirmedSeq ?? 0)
        || (b.lastConfirmedAt ?? 0) - (a.lastConfirmedAt ?? 0)
      ))[0];
    if (latest) {
      seedPushToken = latest.token.trim();
    }
  }
  if (initGen !== nativePushGeneration) return;
  const expectedAuth = cleanUserId
    ? { serverOrigin: normalizedUrl, userId: cleanUserId }
    : undefined;
  void syncNativePersonalAssistantDevice({
    ...(seedPushToken ? { pushToken: seedPushToken } : {}),
    ...(expectedAuth ? { expectedAuth } : {}),
  });

  if (platform === 'android' && !isFcmBuild()) {
    await initAndroidBackgroundPush(apiKey, cfWorkerUrl);
    return;
  }
  await initApnsOrFcm(apiKey, cfWorkerUrl, userId, initGen);
}

function isFcmBuild(): boolean {
  // Inline Vite/Vitest harnesses do not define the production macro. Preserve
  // the historical default (FCM enabled) while making the pure build explicit.
  return typeof __PUSH_FCM__ === 'undefined' || __PUSH_FCM__;
}

export function isAndroidBackgroundPushSupportedBuild(): boolean {
  return isNative() && getPlatform() === 'android' && !isFcmBuild();
}

export function getLocalAndroidBackgroundPushEnabled(): boolean {
  try {
    return localStorage.getItem(ANDROID_BG_PUSH_ENABLED_KEY) !== '0';
  } catch {
    return true;
  }
}

export function setLocalAndroidBackgroundPushEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(ANDROID_BG_PUSH_ENABLED_KEY, enabled ? '1' : '0');
  } catch {
    // ignore unavailable storage
  }
}

function emitAndroidBgStatus(status: AndroidBackgroundPushStatus | null): void {
  lastAndroidBgStatus = status;
  for (const listener of androidBgStatusListeners) {
    listener(status);
  }
}

async function getBackgroundPushPlugin(): Promise<BackgroundPushPluginContract | null> {
  if (!isAndroidBackgroundPushSupportedBuild()) return null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const cap = (globalThis as any).Capacitor;
  if (cap?.Plugins?.BackgroundPush) {
    return cap.Plugins.BackgroundPush as BackgroundPushPluginContract;
  }
  if (typeof cap?.isPluginAvailable === 'function' && cap.isPluginAvailable('BackgroundPush')) {
    const { registerPlugin } = await import('@capacitor/core');
    return registerPlugin<BackgroundPushPluginContract>('BackgroundPush');
  }
  return null;
}

async function mountAndroidBackgroundListeners(plugin: BackgroundPushPluginContract): Promise<void> {
  if (androidBgListenersMounted) return;
  androidBgListenersMounted = true;
  await plugin.addListener('backgroundPushActionPerformed', (payload) => {
    if (!activeAndroidBgAuth) return;
    const data: Record<string, string> = {};
    if (typeof payload?.serverId === 'string') data.serverId = payload.serverId;
    if (typeof payload?.session === 'string') data.session = payload.session;
    handleNotificationOpen(data);
  });
  await plugin.addListener('backgroundPushStateChanged', (payload) => {
    if (!activeAndroidBgAuth) return;
    if (payload && typeof payload.supported === 'boolean') {
      emitAndroidBgStatus(payload as unknown as AndroidBackgroundPushStatus);
    }
  });
}

function isDebugOrTestRuntime(): boolean {
  try {
    const metaEnv = (import.meta as { env?: { DEV?: boolean; MODE?: string } }).env;
    if (metaEnv?.DEV === true || metaEnv?.MODE === 'test') return true;
  } catch {
    // ignore
  }
  return false;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower === '[::1]';
}

export function normalizeAndroidBgServerUrl(rawUrl: string | null | undefined): string | null {
  const trimmed = String(rawUrl ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return null;
    if (parsed.protocol === 'https:') {
      return parsed.toString().replace(/\/+$/, '');
    }
    if (parsed.protocol === 'http:' && isDebugOrTestRuntime() && isLoopbackHost(parsed.hostname)) {
      return parsed.toString().replace(/\/+$/, '');
    }
    return null;
  } catch {
    return null;
  }
}

function enqueueAndroidBgLifecycle<T>(task: () => Promise<T>, timeoutMs = 2_500): Promise<T> {
  const runTask = () => raceWithTimeout(
    Promise.resolve().then(task),
    timeoutMs,
    () => undefined as unknown as T,
  );
  const next = androidBgLifecycleQueue.then(runTask, runTask);
  androidBgLifecycleQueue = next.then(() => undefined, () => undefined);
  return next;
}

function isAndroidBgAuthCurrent(
  generation: number,
  expectedAuth: { apiKey: string; serverUrl: string } | null,
): boolean {
  if (generation !== androidBgAuthGeneration) return false;
  if (!expectedAuth) return activeAndroidBgAuth === null;
  return (
    activeAndroidBgAuth !== null
    && activeAndroidBgAuth.apiKey === expectedAuth.apiKey
    && activeAndroidBgAuth.serverUrl === expectedAuth.serverUrl
  );
}

async function initAndroidBackgroundPush(apiKey: string, cfWorkerUrl: string): Promise<void> {
  const trimmedKey = apiKey.trim();
  const normalizedUrl = normalizeAndroidBgServerUrl(cfWorkerUrl);
  if (!trimmedKey || !normalizedUrl) {
    await stopAndroidBackgroundPushOnLogout();
    return;
  }

  const myGen = ++androidBgAuthGeneration;
  const boundAuth = { apiKey: trimmedKey, serverUrl: normalizedUrl };
  activeAndroidBgAuth = boundAuth;

  const plugin = await getBackgroundPushPlugin();
  if (!isAndroidBgAuthCurrent(myGen, boundAuth)) return;
  if (!plugin) {
    pushSupported = false;
    return;
  }

  await mountAndroidBackgroundListeners(plugin);
  if (!isAndroidBgAuthCurrent(myGen, boundAuth)) return;

  try {
    const pending = await plugin.consumePendingNotification();
    if (!isAndroidBgAuthCurrent(myGen, boundAuth)) return;
    if (pending?.notification && (pending.notification.serverId || pending.notification.session)) {
      const navData: Record<string, string> = {};
      if (pending.notification.serverId) navData.serverId = pending.notification.serverId;
      if (pending.notification.session) navData.session = pending.notification.session;
      handleNotificationOpen(navData);
    }
  } catch {
    // ignore failed pending read
  }

  let status = await plugin.getStatus();
  if (!isAndroidBgAuthCurrent(myGen, boundAuth)) return;
  if (!status?.supported) {
    pushSupported = false;
    emitAndroidBgStatus(status ?? null);
    return;
  }

  const userEnabled = getLocalAndroidBackgroundPushEnabled();
  if (!userEnabled) {
    await enqueueAndroidBgLifecycle(async () => {
      if (!isAndroidBgAuthCurrent(myGen, boundAuth)) return;
      if (status.running || status.enabled) {
        await plugin.stop();
        if (!isAndroidBgAuthCurrent(myGen, boundAuth)) return;
        status = await plugin.getStatus();
      }
      if (!isAndroidBgAuthCurrent(myGen, boundAuth)) return;
      pushSupported = status.notificationsGranted;
      emitAndroidBgStatus(status);
    });
    return;
  }

  let granted = status.notificationsGranted;
  if (!granted) {
    const req = await plugin.requestNotificationPermission();
    if (!isAndroidBgAuthCurrent(myGen, boundAuth)) return;
    granted = Boolean(req?.granted);
  }
  if (!granted) {
    const nextStatus = await plugin.getStatus();
    if (!isAndroidBgAuthCurrent(myGen, boundAuth)) return;
    pushSupported = false;
    emitAndroidBgStatus(nextStatus);
    return;
  }

  await enqueueAndroidBgLifecycle(async () => {
    if (!isAndroidBgAuthCurrent(myGen, boundAuth) || !getLocalAndroidBackgroundPushEnabled()) return;
    const startRes = await plugin.start({ serverUrl: boundAuth.serverUrl, apiKey: boundAuth.apiKey });
    if (!isAndroidBgAuthCurrent(myGen, boundAuth)) return;
    pushSupported = Boolean(startRes?.started);
    emitAndroidBgStatus(await plugin.getStatus());
  });
}

export async function getAndroidBackgroundPushStatus(): Promise<AndroidBackgroundPushStatus | null> {
  const plugin = await getBackgroundPushPlugin();
  if (!plugin) return null;
  const status = await plugin.getStatus();
  emitAndroidBgStatus(status);
  return status;
}

export function subscribeAndroidBackgroundPushStatus(
  listener: (status: AndroidBackgroundPushStatus | null) => void,
): () => void {
  androidBgStatusListeners.add(listener);
  if (lastAndroidBgStatus) {
    listener(lastAndroidBgStatus);
  }
  return () => {
    androidBgStatusListeners.delete(listener);
  };
}

export async function enableAndroidBackgroundPush(): Promise<AndroidBackgroundPushStatus | null> {
  // Only App-generation-verified initAndroidBackgroundPush() may bind credentials;
  // Settings toggle captures the currently bound auth snapshot + generation atomically.
  const myGen = androidBgAuthGeneration;
  const boundAuth = activeAndroidBgAuth ? { ...activeAndroidBgAuth } : null;

  const plugin = await getBackgroundPushPlugin();
  if (!plugin) return null;
  if (!isAndroidBgAuthCurrent(myGen, boundAuth)) return null;

  setLocalAndroidBackgroundPushEnabled(true);
  let status = await plugin.getStatus();
  if (!isAndroidBgAuthCurrent(myGen, boundAuth)) return null;
  if (!status.notificationsGranted) {
    const req = await plugin.requestNotificationPermission();
    if (!isAndroidBgAuthCurrent(myGen, boundAuth)) return null;
    if (!req?.granted) {
      status = await plugin.getStatus();
      if (!isAndroidBgAuthCurrent(myGen, boundAuth)) return null;
      pushSupported = false;
      emitAndroidBgStatus(status);
      return status;
    }
  }

  if (boundAuth && isAndroidBgAuthCurrent(myGen, boundAuth)) {
    await enqueueAndroidBgLifecycle(async () => {
      if (!isAndroidBgAuthCurrent(myGen, boundAuth) || !getLocalAndroidBackgroundPushEnabled()) return;
      const startRes = await plugin.start({ serverUrl: boundAuth.serverUrl, apiKey: boundAuth.apiKey });
      if (!isAndroidBgAuthCurrent(myGen, boundAuth)) return;
      pushSupported = Boolean(startRes?.started);
    });
  }
  if (!isAndroidBgAuthCurrent(myGen, boundAuth)) return null;
  status = await plugin.getStatus();
  if (!isAndroidBgAuthCurrent(myGen, boundAuth)) return null;
  emitAndroidBgStatus(status);
  return status;
}

export async function disableAndroidBackgroundPush(): Promise<AndroidBackgroundPushStatus | null> {
  const plugin = await getBackgroundPushPlugin();
  setLocalAndroidBackgroundPushEnabled(false);
  pushSupported = false;
  if (!plugin) return null;
  return enqueueAndroidBgLifecycle(async () => {
    await plugin.stop();
    const status = await plugin.getStatus();
    emitAndroidBgStatus(status);
    return status;
  });
}

export async function requestAndroidNotificationPermission(): Promise<AndroidBackgroundPushStatus | null> {
  const plugin = await getBackgroundPushPlugin();
  if (!plugin) return null;
  const myGen = androidBgAuthGeneration;
  const boundAuth = activeAndroidBgAuth ? { ...activeAndroidBgAuth } : null;
  const res = await plugin.requestNotificationPermission();
  if (myGen !== androidBgAuthGeneration) return null;
  if (res?.granted && getLocalAndroidBackgroundPushEnabled() && boundAuth && isAndroidBgAuthCurrent(myGen, boundAuth)) {
    await enqueueAndroidBgLifecycle(async () => {
      if (!isAndroidBgAuthCurrent(myGen, boundAuth) || !getLocalAndroidBackgroundPushEnabled()) return;
      const startRes = await plugin.start({
        serverUrl: boundAuth.serverUrl,
        apiKey: boundAuth.apiKey,
      });
      if (!isAndroidBgAuthCurrent(myGen, boundAuth)) return;
      pushSupported = Boolean(startRes?.started);
    });
  }
  if (myGen !== androidBgAuthGeneration) return null;
  const status = await plugin.getStatus();
  if (myGen !== androidBgAuthGeneration) return null;
  emitAndroidBgStatus(status);
  return status;
}

export async function requestAndroidBatteryOptimizationExemption(): Promise<AndroidBackgroundPushStatus | null> {
  const plugin = await getBackgroundPushPlugin();
  if (!plugin) return null;
  await plugin.requestIgnoreBatteryOptimizations();
  const status = await plugin.getStatus();
  emitAndroidBgStatus(status);
  return status;
}

export async function stopAndroidBackgroundPushOnLogout(): Promise<void> {
  const logoutPushGen = ++nativePushGeneration;
  const logoutAndroidGen = ++androidBgAuthGeneration;
  activeAndroidBgAuth = null;
  activeLiveActivityLocaleResync = null;
  pushSupported = false;
  // Invalidate assistant generation, cached push token, and lifecycle listeners
  // synchronously before any await so a slow listener teardown cannot let an
  // in-flight sync survive or clear a newer login's binding after resuming.
  detachNativePersonalAssistantLifecycleListeners();
  const clearAssistantPromise = clearNativePersonalAssistantAuth();
  await raceWithTimeout(removeApnsFcmListeners().catch(() => undefined), 1_500, () => undefined);
  if (nativePushGeneration === logoutPushGen) {
    await clearNativePushReplyAuth();
  }
  await clearAssistantPromise;
  await enqueueAndroidBgLifecycle(async () => {
    if (androidBgAuthGeneration !== logoutAndroidGen) return;
    const plugin = await getBackgroundPushPlugin();
    if (!plugin || androidBgAuthGeneration !== logoutAndroidGen) return;
    await raceWithTimeout(plugin.stop().catch(() => undefined), 2_500, () => undefined);
    if (androidBgAuthGeneration !== logoutAndroidGen) return;
    const status = await raceWithTimeout(plugin.getStatus().catch(() => null), 1_500, () => null);
    if (androidBgAuthGeneration !== logoutAndroidGen) return;
    emitAndroidBgStatus(status);
  }, 2_500);
  await waitForInFlightPushRegistrations(2_500);
}

async function removeApnsFcmListeners(): Promise<void> {
  const disposeLiveActivity = liveActivityTokenDispose;
  liveActivityTokenDispose = null;
  try {
    disposeLiveActivity?.();
  } catch {
    // Ignore cleanup errors
  }
  const handles = apnsFcmListenerHandles.splice(0, apnsFcmListenerHandles.length);
  apnsFcmListenerHandles = [];
  await Promise.allSettled(handles.map((h) => h.remove?.().catch(() => {})));
}

/**
 * Unified push teardown & remote unregister delegate.
 */
export async function preparePushNotificationsForAccountSwitch(options?: {
  serverUrl?: string | null;
  fromUserId?: string | null;
  fromApiKey?: string | null;
  toUserId?: string | null;
  requireConfirmed?: boolean;
  pruneUnrecoverable?: boolean;
  historyCleanupMode?: 'confirmed' | 'best_effort';
}): Promise<{ ok: boolean; status?: number; error?: string }> {
  const { preparePushNotificationsForAccountSwitch: runSwitchCleanup } = await import('./push-account-switch.js');
  return runSwitchCleanup(options);
}

export function setLiveActivitySyncTimeoutMsForTesting(ms: number): void {
  liveActivitySyncTimeoutMs = Math.max(10, ms);
}

export function getNativePushGeneration(): number {
  return nativePushGeneration;
}

export function resetAndroidBackgroundPushStateForTesting(): void {
  pushSupported = false;
  activeAndroidBgAuth = null;
  androidBgAuthGeneration = 0;
  nativePushGeneration = 0;
  androidBgLifecycleQueue = Promise.resolve();
  apnsFcmListenerHandles = [];
  liveActivityTokenDispose = null;
  activeLiveActivityLocaleResync = null;
  liveActivitySyncTimeoutMs = DEFAULT_LIVE_ACTIVITY_SYNC_TIMEOUT_MS;
  liveActivitySyncQueue = Promise.resolve();
  for (const c of liveActivityInFlightControllers) {
    try { c.abort(); } catch { /* ignore */ }
  }
  liveActivityInFlightControllers.clear();
  for (const c of pushRegisterInFlightControllers) {
    try { c.abort(); } catch { /* ignore */ }
  }
  pushRegisterInFlightControllers.clear();
  resetPushTokenRegistryForTests();
  androidBgLifecycleQueue = Promise.resolve();
  androidBgListenersMounted = false;
  lastAndroidBgStatus = null;
  androidBgStatusListeners.clear();
}

// ── APNs (iOS) / FCM (International Android) via @capacitor/push-notifications ──

async function initApnsOrFcm(
  apiKey: string,
  cfWorkerUrl: string,
  explicitUserId?: string | null,
  expectedInitGen?: number,
): Promise<void> {
  if (expectedInitGen !== undefined && expectedInitGen !== nativePushGeneration) return;
  const myGen = expectedInitGen ?? ++nativePushGeneration;
  // Dynamic import to avoid bundling on web
  // @ts-ignore
  const { PushNotifications } = await import('@capacitor/push-notifications');
  if (myGen !== nativePushGeneration) return;

  const perms = await PushNotifications.checkPermissions();
  if (myGen !== nativePushGeneration) return;
  if (perms.receive !== 'granted') {
    const req = await PushNotifications.requestPermissions();
    if (myGen !== nativePushGeneration) return;
    if (req.receive !== 'granted') return;
  }

  await removeApnsFcmListeners();
  if (myGen !== nativePushGeneration) return;

  // Attach listeners BEFORE calling PushNotifications.register(): on iOS, APNs can
  // invoke the 'registration' callback synchronously/immediately when a token is cached.
  // Track every installed handle inside one ownership scope so a partial addListener
  // failure, register() failure, or mid-setup cancellation cleans up every handle.
  const ownHandles: Array<{ remove?: () => Promise<void> }> = [];
  const cleanupOwnHandles = async (): Promise<void> => {
    if (apnsFcmListenerHandles === ownHandles) {
      apnsFcmListenerHandles = [];
    }
    const toRemove = ownHandles.splice(0, ownHandles.length);
    await Promise.allSettled(toRemove.map((h) => h?.remove?.().catch(() => {})));
  };
  const trackHandleSync = (handle: { remove?: () => Promise<void> } | undefined): boolean => {
    if (handle) ownHandles.push(handle);
    return myGen === nativePushGeneration;
  };
  try {
    if (!trackHandleSync(await PushNotifications.addListener('registration', async (token) => {
      if (myGen !== nativePushGeneration) return;
      const platform: PushPlatform =
        getPlatform() === 'ios' ? PUSH_PLATFORM_IOS : PUSH_PLATFORM_ANDROID_FCM;
      await registerDeviceToken(token.value, platform, apiKey, cfWorkerUrl, myGen, explicitUserId);
    }))) {
      await cleanupOwnHandles();
      return;
    }
    if (!trackHandleSync(await PushNotifications.addListener('registrationError', (error) => {
      if (myGen !== nativePushGeneration) return;
      console.warn('Push registration error:', error);
    }))) {
      await cleanupOwnHandles();
      return;
    }
    if (!trackHandleSync(await PushNotifications.addListener('pushNotificationReceived', (notification) => {
      if (myGen !== nativePushGeneration) return;
      console.log('Push received:', notification);
      emitSecurityAlertFromNativePush(notification);
    }))) {
      await cleanupOwnHandles();
      return;
    }
    if (!trackHandleSync(await PushNotifications.addListener('pushNotificationActionPerformed', (action) => {
      if (myGen !== nativePushGeneration) return;
      console.log('Push action:', action);
      const data = action.notification.data as Record<string, string> | undefined;
      handleNotificationOpen(data);
    }))) {
      await cleanupOwnHandles();
      return;
    }

    // Re-check generation synchronously immediately before publishing handles,
    // flipping pushSupported, and invoking PushNotifications.register() (zero await gap).
    if (myGen !== nativePushGeneration) {
      await cleanupOwnHandles();
      return;
    }
    apnsFcmListenerHandles = ownHandles;
    pushSupported = true;
    await PushNotifications.register();
    if (myGen !== nativePushGeneration) {
      await cleanupOwnHandles();
      return;
    }
  } catch (err) {
    await cleanupOwnHandles();
    if (myGen === nativePushGeneration) {
      throw err;
    }
    return;
  }

  // Run optional ImcodesPro Live Activity sync on an independent bounded path so a slow/hung
  // optional plugin getter or endpoint never delays APNs/FCM registration.
  void initNativeProLiveActivityTokenSync(apiKey, cfWorkerUrl, myGen, explicitUserId);
}

// ── Shared helpers ───────────────────────────────────────────────────────────

function handleNotificationOpen(data: Record<string, string> | undefined): void {
  if (data?.serverId || data?.session) {
    window.dispatchEvent(new CustomEvent('deck:navigate', {
      detail: { serverId: data.serverId, session: data.session, preferWorkspaceAggregate: true },
    }));
  }
  // Force a fresh HTTP backfill of the now-active session regardless of
  // whether navigation actually switched sessions. If the target session
  // was already mounted, `setActiveSession` no-ops and the mount-time
  // backfill never fires — the user would see stale messages until the
  // next WS event. Dispatching ACTIVE_TIMELINE_REFRESH_EVENT pulls the
  // latest timeline via the history API immediately.
  //
  // Dispatch twice to cover two race windows:
  //   1. Synchronous — already-mounted SessionPane listeners catch it.
  //   2. After two requestAnimationFrame ticks — gives React time to
  //      re-render from the deck:navigate → setActiveSession update
  //      above so a SessionPane that mounts for a just-activated
  //      session (cold tab, notification for a previously-unvisited
  //      session) can still attach its listener and catch the refresh.
  //      useTimeline's handler is idempotent — the 200ms debounce inside
  //      fireHttpBackfill coalesces back-to-back dispatches.
  const fireRefresh = (): void => {
    try { window.dispatchEvent(new CustomEvent(ACTIVE_TIMELINE_REFRESH_EVENT)); } catch { /* ignore */ }
  };
  fireRefresh();
  requestAnimationFrame(() => requestAnimationFrame(fireRefresh));
}

export const PUSH_NOTIFICATION_PREFERENCES_KEY = 'imcodes.push_notification_preferences';
export const PUSH_ENABLED_SERVERS_PREFERENCES_KEY = 'imcodes.push_enabled_server_ids';

interface SyncedLocalPreference<TValue> {
  hasUnsyncedEdits: () => boolean;
  getLastSyncedGeneration: () => number;
  getCurrentEditGeneration: () => number;
  resetForTesting: () => void;
  getLocal: () => TValue;
  setLocal: (value: TValue) => void;
  recordEdit: (value: TValue) => number;
  rollbackTo: (previousValue: TValue, expectedGen: number) => boolean;
  subscribe: (listener: (value: TValue) => void) => () => void;
  applyRemoteIfClean: (raw: unknown, startGen: number, wasDirtyAtStart: boolean) => TValue | undefined;
  sync: (value: TValue) => Promise<boolean>;
  commit: (value: TValue, fallbackPrevious?: TValue) => Promise<boolean>;
}

function createSyncedLocalPreference<TValue>(options: {
  storageKey: string;
  getDefault: () => TValue;
  parseValue: (raw: unknown) => TValue | undefined;
  serializeLocal: (value: TValue) => string | null;
  buildPostBody: (value: TValue) => Record<string, unknown>;
}): SyncedLocalPreference<TValue> {
  let currentEditGeneration = 0;
  let lastSyncedGeneration = 0;
  let syncQueue: Promise<void> = Promise.resolve();
  let pendingSync: { value: TValue; generation: number } | null = null;
  let confirmedSnapshot: { hasValue: boolean; value: TValue } = {
    hasValue: false,
    value: options.getDefault(),
  };
  let preDirtyBaseline: { hasValue: boolean; value: TValue } = {
    hasValue: false,
    value: options.getDefault(),
  };
  let lastBatchAttempt: { coveredGen: number; ok: boolean } | null = null;
  const listeners = new Set<(value: TValue) => void>();

  const cloneValue = (value: TValue): TValue =>
    (Array.isArray(value) ? [...value] : value) as TValue;

  const notify = (value: TValue): void => {
    for (const listener of listeners) {
      listener(cloneValue(value));
    }
  };

  const hasUnsyncedEdits = (): boolean => {
    if (pendingSync !== null) return true;
    if (currentEditGeneration > lastSyncedGeneration) {
      try {
        if (typeof localStorage !== 'undefined' && localStorage.getItem(options.storageKey) === null) {
          currentEditGeneration = 0;
          lastSyncedGeneration = 0;
          return false;
        }
      } catch {
        // ignore
      }
      return true;
    }
    return false;
  };

  const getLocal = (): TValue => {
    try {
      const raw = localStorage.getItem(options.storageKey);
      if (raw !== null) {
        const parsed = options.parseValue(JSON.parse(raw));
        if (parsed !== undefined) {
          return parsed;
        }
      }
    } catch {
      // fallback
    }
    return options.getDefault();
  };

  const setLocal = (value: TValue): void => {
    try {
      const serialized = options.serializeLocal(value);
      if (serialized === null) {
        localStorage.removeItem(options.storageKey);
      } else {
        localStorage.setItem(options.storageKey, serialized);
      }
    } catch {
      // ignore
    }
    notify(value);
  };

  const capturePreDirtyBaselineIfClean = (): void => {
    if (
      !confirmedSnapshot.hasValue
      && !preDirtyBaseline.hasValue
      && currentEditGeneration === lastSyncedGeneration
      && pendingSync === null
    ) {
      preDirtyBaseline = {
        hasValue: true,
        value: cloneValue(getLocal()),
      };
    }
  };

  const recordEdit = (value: TValue): number => {
    capturePreDirtyBaselineIfClean();
    currentEditGeneration++;
    setLocal(value);
    return currentEditGeneration;
  };

  const rollbackTo = (previousValue: TValue, expectedGen: number): boolean => {
    if (currentEditGeneration !== expectedGen) return false;
    // Never roll back to an unconfirmed optimistic intermediate value supplied by a caller:
    // prefer the last server-confirmed snapshot, else the clean pre-dirty baseline captured before
    // this unconfirmed edit chain began.
    const rollbackTarget = confirmedSnapshot.hasValue
      ? cloneValue(confirmedSnapshot.value)
      : preDirtyBaseline.hasValue
        ? cloneValue(preDirtyBaseline.value)
        : cloneValue(previousValue);
    pendingSync = null;
    preDirtyBaseline = { hasValue: false, value: options.getDefault() };
    lastBatchAttempt = null;
    lastSyncedGeneration = currentEditGeneration;
    setLocal(rollbackTarget);
    return true;
  };

  const subscribe = (listener: (value: TValue) => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const applyRemoteIfClean = (raw: unknown, startGen: number, wasDirtyAtStart: boolean): TValue | undefined => {
    const valid = options.parseValue(raw);
    if (valid === undefined) return undefined;
    // Guard against:
    // 1. Reads initiated while dirty (un-ACKed/pending local edits) - cannot be upgraded by subsequent ACK;
    // 2. Reads arriving after newer local edits were made;
    // 3. Reads completing while local state is currently dirty.
    if (wasDirtyAtStart || currentEditGeneration > startGen || hasUnsyncedEdits()) {
      return undefined;
    }
    confirmedSnapshot = { hasValue: true, value: cloneValue(valid) };
    preDirtyBaseline = { hasValue: false, value: options.getDefault() };
    setLocal(valid);
    return valid;
  };

  const sync = async (value: TValue): Promise<boolean> => {
    const gen = recordEdit(value);
    pendingSync = { value, generation: gen };
    let ok = true;

    const myAttempt = syncQueue.then(async () => {
      if (!pendingSync || lastSyncedGeneration >= gen) {
        ok = true;
        return;
      }
      if (lastBatchAttempt && gen <= lastBatchAttempt.coveredGen) {
        ok = lastBatchAttempt.ok;
        return;
      }
      const targetGen = pendingSync.generation;
      const toSend = pendingSync.value;
      try {
        const res = await apiFetch<{ ok?: boolean }>('/api/push/preferences', {
          method: 'POST',
          body: JSON.stringify(options.buildPostBody(toSend)),
        });
        if (res && res.ok !== false) {
          if (lastSyncedGeneration < targetGen) {
            lastSyncedGeneration = targetGen;
          }
          confirmedSnapshot = { hasValue: true, value: cloneValue(toSend) };
          preDirtyBaseline = { hasValue: false, value: options.getDefault() };
          if (pendingSync && pendingSync.generation <= targetGen) {
            pendingSync = null;
          }
          lastBatchAttempt = { coveredGen: targetGen, ok: true };
          ok = true;
        } else {
          throw new Error('Push preferences update failed');
        }
      } catch (err) {
        ok = false;
        lastBatchAttempt = { coveredGen: targetGen, ok: false };
        console.warn('Failed to sync push notification preferences:', err);
        // Do NOT clear pendingSync on failure, retaining dirty state for subsequent sync/read guards
      }
    });

    syncQueue = myAttempt;
    await myAttempt;
    return ok;
  };

  const commit = async (value: TValue, fallbackPrevious?: TValue): Promise<boolean> => {
    const expectedGen = currentEditGeneration + 1;
    const ok = await sync(value);
    if (!ok) {
      rollbackTo(fallbackPrevious === undefined ? options.getDefault() : fallbackPrevious, expectedGen);
    }
    return ok;
  };

  return {
    hasUnsyncedEdits,
    getLastSyncedGeneration: () => lastSyncedGeneration,
    getCurrentEditGeneration: () => currentEditGeneration,
    resetForTesting: () => {
      currentEditGeneration = 0;
      lastSyncedGeneration = 0;
      syncQueue = Promise.resolve();
      pendingSync = null;
      confirmedSnapshot = { hasValue: false, value: options.getDefault() };
      preDirtyBaseline = { hasValue: false, value: options.getDefault() };
      lastBatchAttempt = null;
      listeners.clear();
    },
    getLocal,
    setLocal,
    recordEdit,
    rollbackTo,
    subscribe,
    applyRemoteIfClean,
    sync,
    commit,
  };
}

const pushTypesPref = createSyncedLocalPreference<PushNotificationType[]>({
  storageKey: PUSH_NOTIFICATION_PREFERENCES_KEY,
  getDefault: () => [...DEFAULT_PUSH_NOTIFICATION_TYPES],
  parseValue: (raw) => (Array.isArray(raw) ? raw.filter(isPushNotificationType) : undefined),
  serializeLocal: (value) => JSON.stringify(value),
  buildPostBody: (types) => ({ types }),
});

const pushServersPref = createSyncedLocalPreference<string[] | null>({
  storageKey: PUSH_ENABLED_SERVERS_PREFERENCES_KEY,
  getDefault: () => (DEFAULT_PUSH_ENABLED_SERVER_IDS ? [...DEFAULT_PUSH_ENABLED_SERVER_IDS] : null),
  parseValue: (raw) => {
    if (raw === null) return null;
    if (Array.isArray(raw)) return sanitizePushEnabledServerIds(raw);
    return undefined;
  },
  serializeLocal: (value) => (value === null ? null : JSON.stringify(sanitizePushEnabledServerIds(value))),
  buildPostBody: (enabledServerIds) => ({
    enabledServerIds: enabledServerIds === null ? null : sanitizePushEnabledServerIds(enabledServerIds),
  }),
});

export function hasUnsyncedPushNotificationEdits(): boolean {
  return pushTypesPref.hasUnsyncedEdits();
}

export function getLastSyncedPushNotificationGeneration(): number {
  return pushTypesPref.getLastSyncedGeneration();
}

export function hasUnsyncedPushEnabledServerEdits(): boolean {
  return pushServersPref.hasUnsyncedEdits();
}

export function resetPushNotificationPreferencesStateForTesting(): void {
  pushTypesPref.resetForTesting();
  pushServersPref.resetForTesting();
}

export function getLocalPushNotificationPreferences(): PushNotificationType[] {
  return pushTypesPref.getLocal();
}

export function setLocalPushNotificationPreferences(types: PushNotificationType[]): void {
  pushTypesPref.setLocal(types);
}

export function recordLocalPushNotificationEdit(types: PushNotificationType[]): number {
  return pushTypesPref.recordEdit(types);
}

export function getCurrentPushNotificationEditGeneration(): number {
  return pushTypesPref.getCurrentEditGeneration();
}

export function getLocalPushEnabledServers(): string[] | null {
  return pushServersPref.getLocal();
}

export function setLocalPushEnabledServers(serverIds: string[] | null): void {
  pushServersPref.setLocal(serverIds === null ? null : sanitizePushEnabledServerIds(serverIds));
}

export function recordLocalPushEnabledServersEdit(serverIds: string[] | null): number {
  return pushServersPref.recordEdit(serverIds === null ? null : sanitizePushEnabledServerIds(serverIds));
}

export interface PushNotificationSettingsSnapshot {
  types: PushNotificationType[] | null;
  enabledServerIds: string[] | null | undefined;
}

export async function fetchPushNotificationSettings(): Promise<PushNotificationSettingsSnapshot | null> {
  const typesStartGen = pushTypesPref.getCurrentEditGeneration();
  const typesDirtyAtStart = pushTypesPref.hasUnsyncedEdits();
  const serversStartGen = pushServersPref.getCurrentEditGeneration();
  const serversDirtyAtStart = pushServersPref.hasUnsyncedEdits();
  try {
    const res = await apiFetch<{
      ok: boolean;
      types?: unknown;
      enabledServerIds?: unknown;
    }>('/api/push/preferences');
    if (res?.ok && Array.isArray(res.types)) {
      const types = pushTypesPref.applyRemoteIfClean(res.types, typesStartGen, typesDirtyAtStart) ?? null;
      const enabledServerIds = res.enabledServerIds === undefined
        ? undefined
        : pushServersPref.applyRemoteIfClean(res.enabledServerIds, serversStartGen, serversDirtyAtStart);
      return { types, enabledServerIds };
    }
  } catch (err) {
    console.warn('Failed to fetch remote push notification preferences:', err);
  }
  return null;
}

export async function fetchPushNotificationPreferences(): Promise<PushNotificationType[] | null> {
  const snapshot = await fetchPushNotificationSettings();
  return snapshot?.types ?? null;
}

export async function syncPushNotificationPreferences(types: PushNotificationType[]): Promise<boolean> {
  return pushTypesPref.sync(types);
}

export function subscribePushNotificationPreferences(
  listener: (types: PushNotificationType[]) => void,
): () => void {
  return pushTypesPref.subscribe(listener);
}

export async function syncPushEnabledServers(serverIds: string[] | null): Promise<boolean> {
  return pushServersPref.sync(serverIds === null ? null : sanitizePushEnabledServerIds(serverIds));
}

export function subscribePushEnabledServers(listener: (serverIds: string[] | null) => void): () => void {
  return pushServersPref.subscribe(listener);
}

/**
 * Optimistically apply `next` enabled server IDs, persist via POST /api/push/preferences,
 * and roll back to the last confirmed snapshot (or clean pre-dirty baseline) if the
 * request fails (provided no newer edit superseded it).
 */
export async function commitPushEnabledServers(
  next: string[] | null,
  previous: string[] | null = null,
): Promise<boolean> {
  const normalizedNext = next === null ? null : sanitizePushEnabledServerIds(next);
  const normalizedPrev = previous === null ? null : sanitizePushEnabledServerIds(previous);
  return pushServersPref.commit(normalizedNext, normalizedPrev);
}

async function registerDeviceToken(
  token: string,
  platform: PushPlatform,
  apiKey: string,
  cfWorkerUrl: string,
  generation?: number,
  explicitUserId?: string | null,
): Promise<void> {
  const normalizedUrl = cfWorkerUrl.replace(/\/+$/, '');
  const run = async (): Promise<void> => runWithPushTargetLock(normalizedUrl, token, async () => {
    try {
      if (generation !== undefined && generation !== nativePushGeneration) return;
      const includeNotificationTypes = hasUnsyncedPushNotificationEdits();
      const body: {
        token: string;
        platform: PushPlatform;
        notificationTypes?: PushNotificationType[];
      } = { token, platform };
      if (includeNotificationTypes) {
        body.notificationTypes = getLocalPushNotificationPreferences();
      }
      const activeUserId = await getActiveAccountId(normalizedUrl).catch(() => null);
      if (generation !== undefined && generation !== nativePushGeneration) return;
      const existingTargets = await getRegisteredPushTargets(normalizedUrl, activeUserId, { includePending: false }).catch(() => []);
      if (generation !== undefined && generation !== nativePushGeneration) return;
      const wasConfirmed = existingTargets.some((t) => t.token === token && t.confirmed === true && t.cleanupKind !== 'history');
      await recordRegisteredPushTarget({
        token,
        platform,
        apiKey,
        serverUrl: normalizedUrl,
        userId: activeUserId,
        generation: generation ?? nativePushGeneration,
        confirmed: false,
        supersedeHistory: false,
      });
      const attempt = await fetchPushWithJsonDeadline({
        url: `${normalizedUrl}/api/push/register`,
        init: {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        },
        generation,
        readJsonOnOk: true,
        timeoutMs: liveActivitySyncTimeoutMs,
        abortSet: pushRegisterInFlightControllers,
      });
      if (!attempt.dispatched) {
        return;
      }
      if (attempt.timedOut) {
        // Leave target state intact (confirmed stays `wasConfirmed`) and never clear prior history retries on timeout.
        return;
      }
      const { res, json } = attempt;
      if (!res?.ok) {
        // Keep previously confirmed targets and unknown-outcome failures (5xx, 408, 429)
        // until DELETE /api/push/unregister confirms removal with 2xx.
        if (
          res
          && res.status >= 400
          && res.status < 500
          && res.status !== 408
          && res.status !== 429
          && !wasConfirmed
        ) {
          await clearRegisteredPushTarget(normalizedUrl, activeUserId, token, {
            maxGeneration: generation ?? nativePushGeneration,
            clearPending: false,
            requireUnconfirmed: true,
          });
        }
        return;
      }
      const regPayload = (json && typeof json === 'object' ? json : null) as { unregisterToken?: unknown } | null;
      const unregisterToken = typeof regPayload?.unregisterToken === 'string' && regPayload.unregisterToken
        ? regPayload.unregisterToken
        : undefined;
      const isCurrentGen = generation === undefined || generation === nativePushGeneration;
      await recordRegisteredPushTarget({
        token,
        platform,
        apiKey,
        serverUrl: normalizedUrl,
        userId: activeUserId,
        generation: generation ?? nativePushGeneration,
        confirmed: true,
        supersedeHistory: isCurrentGen,
        ...(unregisterToken ? { unregisterToken } : {}),
      });
      const stillCurrentGen = generation === undefined || generation === nativePushGeneration;
      if (stillCurrentGen) {
        const cleanExplicitUserId = typeof explicitUserId === 'string' && explicitUserId.trim()
          ? explicitUserId.trim()
          : null;
        const userMismatch = Boolean(cleanExplicitUserId && activeUserId && activeUserId !== cleanExplicitUserId);
        const sourceUserId = userMismatch ? null : (cleanExplicitUserId ?? activeUserId);
        if (sourceUserId) {
          void syncNativePersonalAssistantDevice({
            pushToken: token,
            expectedAuth: { serverOrigin: normalizedUrl, userId: sourceUserId },
          });
        }
        if (!includeNotificationTypes) {
          void fetchPushNotificationSettings();
        }
      }
    } catch (err) {
      console.warn('Failed to register push token:', err);
    }
  });
  return trackInFlightPushRegistration(run());
}

async function resolveLiveActivityUserId(normalizedUrl: string, explicitUserId?: string | null): Promise<string | null> {
  const cleanExplicit = typeof explicitUserId === 'string' && explicitUserId.trim() ? explicitUserId.trim() : null;
  if (cleanExplicit) return cleanExplicit;
  return getActiveAccountId(normalizedUrl).catch(() => null);
}

async function fetchPushWithJsonDeadline(options: {
  url: string;
  init: RequestInit;
  generation?: number;
  readJsonOnOk?: boolean;
  timeoutMs?: number;
  abortSet?: Set<AbortController>;
  shouldAbort?: () => boolean;
}): Promise<{ res: Response | null; json: unknown; dispatched: boolean; timedOut: boolean }> {
  if ((options.generation !== undefined && options.generation !== nativePushGeneration) || options.shouldAbort?.()) {
    return { res: null, json: null, dispatched: false, timedOut: false };
  }
  const abortSet = options.abortSet ?? liveActivityInFlightControllers;
  const timeoutMs = options.timeoutMs ?? liveActivitySyncTimeoutMs;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  if (controller) abortSet.add(controller);
  let aborted = false;
  let rejectAbort: ((reason?: unknown) => void) | null = null;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  const timer = setTimeout(() => {
    aborted = true;
    try { controller?.abort(); } catch { /* ignore */ }
    rejectAbort?.(new Error('push_sync_timeout'));
  }, timeoutMs);

  let res: Response | null = null;
  let clonedForJson: Response | null = null;
  try {
    const fetchPromise = fetch(options.url, {
      ...options.init,
      ...(controller ? { signal: controller.signal } : {}),
    });
    fetchPromise.catch(() => {});
    res = await Promise.race([fetchPromise, abortPromise]);
    if (aborted) return { res: null, json: null, dispatched: true, timedOut: true };
    if (!options.readJsonOnOk || !res?.ok) {
      return { res, json: null, dispatched: true, timedOut: false };
    }
    const jsonSource = typeof res.clone === 'function' ? res.clone() : res;
    if (jsonSource !== res) clonedForJson = jsonSource;
    if (typeof jsonSource.json !== 'function') {
      return { res, json: null, dispatched: true, timedOut: false };
    }
    const jsonPromise = jsonSource.json();
    jsonPromise.catch(() => {});
    const json = await Promise.race([jsonPromise, abortPromise]).catch((err) => {
      if (aborted) throw err;
      return null;
    });
    if (aborted) {
      return { res, json: null, dispatched: true, timedOut: true };
    }
    return { res, json, dispatched: true, timedOut: false };
  } catch {
    if (aborted) {
      void clonedForJson?.body?.cancel?.().catch(() => {});
      void res?.body?.cancel?.().catch(() => {});
    }
    return { res, json: null, dispatched: true, timedOut: aborted };
  } finally {
    clearTimeout(timer);
    if (controller) abortSet.delete(controller);
  }
}

async function fetchLiveActivityWithJsonDeadline(options: {
  url: string;
  init: RequestInit;
  generation?: number;
  readJsonOnOk?: boolean;
  shouldAbort?: () => boolean;
}): Promise<{ res: Response | null; json: unknown; dispatched: boolean; timedOut: boolean }> {
  return fetchPushWithJsonDeadline({
    ...options,
    timeoutMs: liveActivitySyncTimeoutMs,
    abortSet: liveActivityInFlightControllers,
  });
}

let liveActivityOpSeq = 0;

function createLiveActivityOpId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `la_${globalThis.crypto.randomUUID()}`;
  }
  liveActivityOpSeq += 1;
  return `la_${Date.now()}_${liveActivityOpSeq}_${Math.random().toString(36).slice(2, 8)}`;
}

export interface LiveActivityUnregisterOutcome {
  ok: boolean;
  status?: number;
  error?: string;
}

export async function performLiveActivityUnregisterWithFence(options: {
  serverUrl: string;
  userId: string | null;
  token: string;
  tokenKind: LiveActivityTokenKind;
  bearerKey: string;
  generation?: number;
  shouldAbort?: () => boolean;
}): Promise<LiveActivityUnregisterOutcome> {
  if (options.shouldAbort?.()) {
    return { ok: false, error: 'aborted_generation_change' };
  }
  const normalizedUrl = options.serverUrl.replace(/\/+$/, '');
  const existingTargets = await getRegisteredLiveActivityTargets(normalizedUrl, options.userId).catch(() => []);
  if (options.shouldAbort?.()) {
    return { ok: false, error: 'aborted_generation_change' };
  }
  const lowerToken = options.token.toLowerCase();
  const matchedTargets = existingTargets.filter((t) => t.token.toLowerCase() === lowerToken);
  const fencedOpIdsSet = new Set<string>();
  let hasLegacyUnsettled = false;
  for (const t of matchedTargets) {
    for (const opId of t.unsettledRegisterOpIds ?? []) {
      fencedOpIdsSet.add(opId);
    }
    if (t.registerUnsettled === true && (t.unsettledRegisterOpIds?.length ?? 0) === 0) {
      hasLegacyUnsettled = true;
    }
  }
  const fencedOpIds = [...fencedOpIdsSet];
  const chunks: string[][] = fencedOpIds.length > 0
    ? Array.from(
        { length: Math.ceil(fencedOpIds.length / LIVE_ACTIVITY_MAX_FENCED_OP_IDS) },
        (_, i) => fencedOpIds.slice(i * LIVE_ACTIVITY_MAX_FENCED_OP_IDS, (i + 1) * LIVE_ACTIVITY_MAX_FENCED_OP_IDS),
      )
    : [[]];

  let clearedAll = false;
  for (const chunk of chunks) {
    if (options.shouldAbort?.()) {
      return { ok: false, error: 'aborted_generation_change' };
    }
    const attempt = await fetchLiveActivityWithJsonDeadline({
      url: `${normalizedUrl}${LIVE_ACTIVITY_UNREGISTER_PATH}`,
      init: {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${options.bearerKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          token: options.token,
          tokenKind: options.tokenKind,
          ...(chunk.length > 0 ? { fencedOpIds: chunk } : {}),
        }),
      },
      generation: options.generation,
      readJsonOnOk: chunk.length > 0,
      shouldAbort: options.shouldAbort,
    });

    if (!attempt.dispatched || options.shouldAbort?.()) {
      return { ok: false, error: 'aborted_generation_change' };
    }
    const { res, json } = attempt;
    if (!res || (!res.ok && res.status !== 404)) {
      return {
        ok: false,
        status: res?.status ?? 0,
        error: 'live_activity_unregister_failed',
      };
    }
    if (res.status === 404) {
      if (options.shouldAbort?.()) {
        return { ok: false, error: 'aborted_generation_change' };
      }
      await clearRegisteredLiveActivityTarget(normalizedUrl, options.userId, options.token);
      return { ok: true };
    }
    if (hasLegacyUnsettled && fencedOpIds.length === 0) {
      return { ok: false, error: 'live_activity_register_unconfirmed' };
    }
    if (chunk.length > 0 && !isLiveActivityFenceConfirmed(json, chunk)) {
      return { ok: false, error: 'live_activity_register_unconfirmed' };
    }
    if (options.shouldAbort?.()) {
      return { ok: false, error: 'aborted_generation_change' };
    }
    clearedAll = await clearLiveActivityFencedTargets({
      serverUrl: normalizedUrl,
      userId: options.userId,
      token: options.token,
      fencedOpIds: chunk,
    });
  }

  if (!clearedAll) {
    return { ok: false, error: 'live_activity_register_unconfirmed' };
  }
  return { ok: true };
}

async function unregisterSingleLiveActivityToken(
  serverUrl: string,
  userId: string | null,
  token: string,
  tokenKind: LiveActivityTokenKind,
  apiKey: string,
  generation: number,
): Promise<void> {
  const run = async (): Promise<void> => {
    try {
      if (generation !== nativePushGeneration) return;
      await performLiveActivityUnregisterWithFence({
        serverUrl,
        userId,
        token,
        tokenKind,
        bearerKey: apiKey,
        generation,
      });
    } catch {
      // Bounded fail-open; target remains tracked for retry during account switch.
    }
  };
  return trackInFlightPushRegistration(run());
}

async function registerSingleLiveActivityToken(
  token: string,
  tokenKind: LiveActivityTokenKind,
  bundleId: string | undefined,
  locale: string | undefined,
  apiKey: string,
  serverUrl: string,
  generation: number,
  explicitUserId?: string | null,
): Promise<void> {
  if (!isValidLiveActivityToken(token)) return;
  const normalizedUrl = serverUrl.replace(/\/+$/, '');
  const run = async (): Promise<void> => runWithPushTargetLock(normalizedUrl, token, async () => {
    let activeUserId: string | null = null;
    let wasConfirmed = false;
    try {
      if (generation !== nativePushGeneration) return;
      activeUserId = await resolveLiveActivityUserId(normalizedUrl, explicitUserId);
      if (generation !== nativePushGeneration) return;
      const existingTargets = await getRegisteredLiveActivityTargets(normalizedUrl, activeUserId, { includePending: false }).catch(() => []);
      if (generation !== nativePushGeneration) return;
      const lowerTok = token.toLowerCase();
      wasConfirmed = existingTargets.some((t) =>
        t.token.toLowerCase() === lowerTok && t.confirmed === true && t.cleanupKind !== 'history');

      const opId = createLiveActivityOpId();
      const started = await markLiveActivityRegisterAttemptStarted(
        {
          token,
          tokenKind,
          bundleId: bundleId ?? null,
          apiKey,
          serverUrl: normalizedUrl,
          userId: activeUserId,
          generation,
          confirmed: false,
        },
        opId,
      );
      if (!started.started) {
        // At unsettled capacity: pause new registrations until pending opIds are fenced/cleared.
        return;
      }

      const attempt = await fetchLiveActivityWithJsonDeadline({
        url: `${normalizedUrl}${LIVE_ACTIVITY_REGISTER_PATH}`,
        init: {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            token,
            tokenKind,
            opId,
            ...(bundleId ? { bundleId } : {}),
            ...(locale ? { locale } : {}),
          }),
        },
        generation,
        readJsonOnOk: false,
      });
      if (!attempt.dispatched) {
        const { remainingUnsettled } = await markLiveActivityRegisterAttemptSettled({
          serverUrl: normalizedUrl,
          userId: activeUserId,
          token,
          opId,
        });
        if (!wasConfirmed && remainingUnsettled === 0) {
          await clearRegisteredLiveActivityTarget(normalizedUrl, activeUserId, token, {
            clearPending: false,
            requireUnconfirmed: true,
          });
        }
        return;
      }
      const { res } = attempt;
      if (res?.ok && !attempt.timedOut) {
        await markLiveActivityRegisterAttemptSettled({
          serverUrl: normalizedUrl,
          userId: activeUserId,
          token,
          opId,
          confirmed: true,
          supersedeHistory: generation === nativePushGeneration,
        });
        return;
      }
      if (res && res.status >= 400 && res.status < 500 && res.status !== 408 && resultIsDeterministic4xx(res.status)) {
        const { remainingUnsettled } = await markLiveActivityRegisterAttemptSettled({
          serverUrl: normalizedUrl,
          userId: activeUserId,
          token,
          opId,
        });
        // Older servers return 404 (no endpoint); 409 operation_fenced means DELETE fenced this opId.
        // For previously confirmed targets keep target on auth/transient 4xx (e.g. 401/403).
        if ((res.status === 404 || res.status === 409) && remainingUnsettled === 0) {
          await clearRegisteredLiveActivityTarget(normalizedUrl, activeUserId, token, {
            clearPending: false,
          });
        } else if (!wasConfirmed && remainingUnsettled === 0) {
          await clearRegisteredLiveActivityTarget(normalizedUrl, activeUserId, token, {
            clearPending: false,
            requireUnconfirmed: true,
          });
        }
        return;
      }
      // Transient 5xx / 408 / 429 / null response keeps opId in unsettledRegisterOpIds.
    } catch {
      // opId remains in unsettledRegisterOpIds until server-fenced DELETE or confirmed register.
    }
  });
  return trackInFlightPushRegistration(run());
}

function resultIsDeterministic4xx(status: number): boolean {
  return status !== 408 && status !== 429;
}

function enqueueLiveActivitySync(fn: () => Promise<void>): Promise<void> {
  const next = liveActivitySyncQueue.catch(() => undefined).then(fn);
  liveActivitySyncQueue = next.catch(() => undefined);
  // Include queued work and its pre-dispatch storage reads in the same drain
  // as the eventual HTTP registration, even before that request exists.
  return trackInFlightPushRegistration(next);
}

async function syncNativeProLiveActivityTokenPayload(
  tokens: NormalizedNativeProLiveActivityTokens | null,
  apiKey: string,
  serverUrl: string,
  generation: number,
  explicitUserId?: string | null,
): Promise<void> {
  if (!tokens || generation !== nativePushGeneration) return;
  await enqueueLiveActivitySync(async () => {
    if (generation !== nativePushGeneration) return;
    const normalizedUrl = serverUrl.replace(/\/+$/, '');
    const activeUserId = await resolveLiveActivityUserId(normalizedUrl, explicitUserId);
    if (generation !== nativePushGeneration) return;

    const existingTargets = await getRegisteredLiveActivityTargets(normalizedUrl, activeUserId).catch(() => []);
    if (generation !== nativePushGeneration) return;

    const resolvedLocale = resolveAppPreferredLiveActivityLocale({
      osFallbackLocale: tokens.locale,
    });

    const dispatches: Promise<void>[] = [];

    if (tokens.updateToken && isValidLiveActivityToken(tokens.updateToken)) {
      const nextLower = tokens.updateToken.toLowerCase();
      dispatches.push(
        registerSingleLiveActivityToken(
          tokens.updateToken,
          LIVE_ACTIVITY_TOKEN_KIND_UPDATE,
          tokens.bundleId,
          resolvedLocale,
          apiKey,
          normalizedUrl,
          generation,
          activeUserId,
        ),
      );
      for (const prev of existingTargets) {
        if (prev.tokenKind === LIVE_ACTIVITY_TOKEN_KIND_UPDATE && prev.token.toLowerCase() !== nextLower) {
          dispatches.push(
            unregisterSingleLiveActivityToken(
              normalizedUrl,
              prev.userId ?? activeUserId,
              prev.token,
              LIVE_ACTIVITY_TOKEN_KIND_UPDATE,
              apiKey,
              generation,
            ),
          );
        }
      }
    } else if (tokens.updateTokenCleared) {
      for (const prev of existingTargets) {
        if (prev.tokenKind === LIVE_ACTIVITY_TOKEN_KIND_UPDATE) {
          dispatches.push(
            unregisterSingleLiveActivityToken(
              normalizedUrl,
              prev.userId ?? activeUserId,
              prev.token,
              LIVE_ACTIVITY_TOKEN_KIND_UPDATE,
              apiKey,
              generation,
            ),
          );
        }
      }
    }

    if (tokens.pushToStartToken && isValidLiveActivityToken(tokens.pushToStartToken)) {
      const nextLower = tokens.pushToStartToken.toLowerCase();
      dispatches.push(
        registerSingleLiveActivityToken(
          tokens.pushToStartToken,
          LIVE_ACTIVITY_TOKEN_KIND_PUSH_TO_START,
          tokens.bundleId,
          resolvedLocale,
          apiKey,
          normalizedUrl,
          generation,
          activeUserId,
        ),
      );
      for (const prev of existingTargets) {
        if (prev.tokenKind === LIVE_ACTIVITY_TOKEN_KIND_PUSH_TO_START && prev.token.toLowerCase() !== nextLower) {
          dispatches.push(
            unregisterSingleLiveActivityToken(
              normalizedUrl,
              prev.userId ?? activeUserId,
              prev.token,
              LIVE_ACTIVITY_TOKEN_KIND_PUSH_TO_START,
              apiKey,
              generation,
            ),
          );
        }
      }
    } else if (tokens.pushToStartTokenCleared) {
      for (const prev of existingTargets) {
        if (prev.tokenKind === LIVE_ACTIVITY_TOKEN_KIND_PUSH_TO_START) {
          dispatches.push(
            unregisterSingleLiveActivityToken(
              normalizedUrl,
              prev.userId ?? activeUserId,
              prev.token,
              LIVE_ACTIVITY_TOKEN_KIND_PUSH_TO_START,
              apiKey,
              generation,
            ),
          );
        }
      }
    }

    await Promise.allSettled(dispatches);
  });
}

export async function resyncNativeProLiveActivityLocale(): Promise<void> {
  if (getPlatform() !== 'ios' || !hasNativeProPlugin()) return;
  const resync = activeLiveActivityLocaleResync;
  if (!resync) return;
  await resync();
}

async function initNativeProLiveActivityTokenSync(
  apiKey: string,
  serverUrl: string,
  generation: number,
  explicitUserId?: string | null,
): Promise<void> {
  if (getPlatform() !== 'ios' || !hasNativeProPlugin() || generation !== nativePushGeneration) return;
  let observedSeq = 0;
  let latestUpdateSeq = 0;
  let latestPushToStartSeq = 0;
  let latestGetterReqSeq = 0;
  const pendingGetterCancellations = new Set<() => void>();

  // Admission must be visible before awaiting the optional getter. Tracking
  // only registerSingleLiveActivityToken leaves an empty-drain window here.
  const syncAuthoritativeGetterSnapshot = (): Promise<void> => trackInFlightPushRegistration((async () => {
    if (generation !== nativePushGeneration) return;
    const reqSeq = ++latestGetterReqSeq;
    const getterStartSeq = ++observedSeq;
    let cancelGetter!: () => void;
    const cancelled = new Promise<null>((resolve) => { cancelGetter = () => resolve(null); });
    pendingGetterCancellations.add(cancelGetter);
    let snapshotTokens: NormalizedNativeProLiveActivityTokens | null;
    try {
      snapshotTokens = await Promise.race([
        getNativeProLiveActivityPushTokens(liveActivitySyncTimeoutMs),
        cancelled,
      ]);
    } finally {
      pendingGetterCancellations.delete(cancelGetter);
    }
    if (generation !== nativePushGeneration || reqSeq !== latestGetterReqSeq) return;

    const preferredLocale = resolveAppPreferredLiveActivityLocale({
      osFallbackLocale: snapshotTokens?.locale,
    });
    if (preferredLocale) {
      void syncNativeProPreferredLocale(preferredLocale);
    }
    if (!snapshotTokens) return;

    const filtered: NormalizedNativeProLiveActivityTokens = {
      ...(latestUpdateSeq <= getterStartSeq && snapshotTokens.updateToken ? { updateToken: snapshotTokens.updateToken } : {}),
      ...(latestUpdateSeq <= getterStartSeq && snapshotTokens.updateTokenCleared ? { updateTokenCleared: true } : {}),
      ...(latestPushToStartSeq <= getterStartSeq && snapshotTokens.pushToStartToken ? { pushToStartToken: snapshotTokens.pushToStartToken } : {}),
      ...(latestPushToStartSeq <= getterStartSeq && snapshotTokens.pushToStartTokenCleared ? { pushToStartTokenCleared: true } : {}),
      ...(snapshotTokens.bundleId ? { bundleId: snapshotTokens.bundleId } : {}),
      ...(snapshotTokens.locale ? { locale: snapshotTokens.locale } : {}),
    };
    if (
      !filtered.updateToken
      && !filtered.pushToStartToken
      && !filtered.updateTokenCleared
      && !filtered.pushToStartTokenCleared
    ) {
      return;
    }
    await syncNativeProLiveActivityTokenPayload(filtered, apiKey, serverUrl, generation, explicitUserId);
  })());

  activeLiveActivityLocaleResync = syncAuthoritativeGetterSnapshot;

  const disposeTokenSub = subscribeNativeProLiveActivityToken((tokens) => {
    if (generation !== nativePushGeneration) return;
    const seq = ++observedSeq;
    if (tokens.updateToken || tokens.updateTokenCleared) latestUpdateSeq = seq;
    if (tokens.pushToStartToken || tokens.pushToStartTokenCleared) latestPushToStartSeq = seq;
    void syncNativeProLiveActivityTokenPayload(tokens, apiKey, serverUrl, generation, explicitUserId);
  });
  const LANGUAGE_CHANGED_HANDLER_KEY = '__imcodesLiveActivityLanguageChangedHandler';
  const onLanguageChanged = (event?: Event) => {
    if (generation !== nativePushGeneration) return;
    const detail = (event as CustomEvent<unknown> | undefined)?.detail;
    const eventLocale = typeof detail === 'string' && detail.trim() ? detail.trim() : undefined;
    const preferredLocale = resolveAppPreferredLiveActivityLocale({ i18nLocale: eventLocale });
    if (preferredLocale) {
      void syncNativeProPreferredLocale(preferredLocale);
    }
    void syncAuthoritativeGetterSnapshot();
  };
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    const prevHandler = (globalThis as Record<string, unknown>)[LANGUAGE_CHANGED_HANDLER_KEY];
    if (typeof prevHandler === 'function' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('imcodes:languageChanged', prevHandler as EventListener);
    }
    (globalThis as Record<string, unknown>)[LANGUAGE_CHANGED_HANDLER_KEY] = onLanguageChanged;
    window.addEventListener('imcodes:languageChanged', onLanguageChanged);
  }
  const dispose = () => {
    // Once retired, these getters cannot write. Release their drain ownership
    // immediately so an optional hung bridge cannot delay an account switch.
    for (const cancel of pendingGetterCancellations) cancel();
    pendingGetterCancellations.clear();
    if (activeLiveActivityLocaleResync === syncAuthoritativeGetterSnapshot) {
      activeLiveActivityLocaleResync = null;
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('imcodes:languageChanged', onLanguageChanged);
    }
    if ((globalThis as Record<string, unknown>)[LANGUAGE_CHANGED_HANDLER_KEY] === onLanguageChanged) {
      delete (globalThis as Record<string, unknown>)[LANGUAGE_CHANGED_HANDLER_KEY];
    }
    disposeTokenSub();
  };
  if (generation !== nativePushGeneration) {
    dispose();
    return;
  }
  liveActivityTokenDispose = dispose;
  await syncAuthoritativeGetterSnapshot();
}

export function isPushSupported(): boolean {
  return pushSupported;
}

export interface ClearDeliveredAskQuestionNotificationsOptions {
  serverId?: string | null;
  session?: string | null;
  toolUseId?: string | null;
  eventId?: string | null;
  questionEventIdHash?: string | null;
  toolUseIds?: ReadonlySet<string>;
  eventIds?: ReadonlySet<string>;
  replyTs?: number;
  excludeToolUseIds?: ReadonlySet<string>;
  excludeEventIds?: ReadonlySet<string>;
  excludeAsync?: boolean;
}

export interface DeliveredNotificationLike {
  data?: unknown;
}

function parseNotificationAskTs(data: Record<string, unknown>): number | undefined {
  const raw = data[PUSH_DATA_ASK_TS_FIELD] ?? data.eventTs;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/** True when a delivered native push notification matches the answered ask.question scope. */
export function matchesDeliveredAskQuestionNotification(
  notification: DeliveredNotificationLike | null | undefined,
  options: ClearDeliveredAskQuestionNotificationsOptions,
): boolean {
  const serverId = typeof options.serverId === 'string' ? options.serverId.trim() : '';
  const session = typeof options.session === 'string' ? options.session.trim() : '';
  if (!serverId || !session) return false;
  const rawData = notification?.data;
  if (!rawData || typeof rawData !== 'object') return false;
  const data = rawData as Record<string, unknown>;
  if (data.type !== PUSH_DATA_TYPE_ASK_QUESTION) return false;
  const notifServerId = typeof data.serverId === 'string' ? data.serverId.trim() : '';
  const notifSession = typeof data.session === 'string' ? data.session.trim() : '';
  if (notifServerId !== serverId || notifSession !== session) return false;

  const targetToolUseId = typeof options.toolUseId === 'string' ? options.toolUseId.trim() : '';
  const targetEventId = typeof options.eventId === 'string' ? options.eventId.trim() : '';
  const targetEventIdHash = typeof options.questionEventIdHash === 'string' ? options.questionEventIdHash.trim() : '';
  const notifToolUseId = typeof data.toolUseId === 'string' ? data.toolUseId.trim() : '';
  const notifQuestionEventId = typeof data[PUSH_DATA_QUESTION_EVENT_ID_FIELD] === 'string'
    ? data[PUSH_DATA_QUESTION_EVENT_ID_FIELD].trim()
    : '';
  const notifQuestionEventIdHash = typeof data[PUSH_DATA_QUESTION_EVENT_ID_HASH_FIELD] === 'string'
    ? data[PUSH_DATA_QUESTION_EVENT_ID_HASH_FIELD].trim()
    : '';
  const notifEventId = typeof data.eventId === 'string' ? data.eventId.trim() : '';
  if (targetToolUseId || targetEventId || targetEventIdHash) {
    const hasExplicitQuestionEventId = Boolean(notifQuestionEventId || notifQuestionEventIdHash);
    // Only compare explicit original question IDs (or legacy eventId-only entries without toolUseId).
    // Never let an injected delivery dedup `data.eventId` reject a valid `toolUseId` match.
    const candidate = hasExplicitQuestionEventId
      ? {
          toolUseId: notifToolUseId,
          eventId: notifQuestionEventId,
          questionEventIdHash: notifQuestionEventIdHash,
        }
      : (notifToolUseId && targetToolUseId)
        ? { toolUseId: notifToolUseId }
        : { toolUseId: notifToolUseId, eventId: notifEventId };
    return matchesAskQuestionIdentity(
      candidate,
      { toolUseId: targetToolUseId, eventId: targetEventId, questionEventIdHash: targetEventIdHash },
    );
  }
  if (notifToolUseId && options.excludeToolUseIds?.has(notifToolUseId)) {
    return false;
  }
  if (notifEventId && options.excludeEventIds?.has(notifEventId)) {
    return false;
  }
  if (notifToolUseId && options.toolUseIds?.has(notifToolUseId)) {
    return true;
  }
  if (notifEventId && options.eventIds?.has(notifEventId)) {
    return true;
  }
  if (options.excludeAsync !== false) {
    if (isCodexAsyncQuestionId(notifToolUseId)) return false;
    const nonBlockingFlag = data[PUSH_DATA_NON_BLOCKING_FIELD];
    if (nonBlockingFlag === true || nonBlockingFlag === '1' || nonBlockingFlag === 'true') {
      return false;
    }
  }
  const replyTs = typeof options.replyTs === 'number' && Number.isFinite(options.replyTs)
    ? options.replyTs
    : undefined;
  const askTs = parseNotificationAskTs(data);
  if (replyTs !== undefined && askTs !== undefined) {
    return askTs < replyTs;
  }
  return false;
}

/**
 * Best-effort removal of matching delivered native ask.question notifications
 * from iOS/Android Notification Center. Fails soft on web, without-FCM builds,
 * or unsupported plugin versions.
 */
export async function clearDeliveredAskQuestionNotifications(
  options: ClearDeliveredAskQuestionNotificationsOptions,
): Promise<number> {
  if (!isNative()) return 0;
  if (getPlatform() === 'android' && !isFcmBuild()) return 0;
  const serverId = typeof options.serverId === 'string' ? options.serverId.trim() : '';
  const session = typeof options.session === 'string' ? options.session.trim() : '';
  if (!serverId || !session) return 0;
  const hasSingleId = (typeof options.toolUseId === 'string' && options.toolUseId.trim().length > 0)
    || (typeof options.eventId === 'string' && options.eventId.trim().length > 0)
    || (typeof options.questionEventIdHash === 'string' && options.questionEventIdHash.trim().length > 0);
  const hasKnownIds = Boolean(
    (options.toolUseIds && options.toolUseIds.size > 0)
    || (options.eventIds && options.eventIds.size > 0),
  );
  const hasReplyTs = typeof options.replyTs === 'number' && Number.isFinite(options.replyTs);
  if (!hasSingleId && !hasKnownIds && !hasReplyTs) return 0;
  try {
    // @ts-ignore
    const { PushNotifications } = await import('@capacitor/push-notifications');
    if (
      typeof PushNotifications?.getDeliveredNotifications !== 'function'
      || typeof PushNotifications?.removeDeliveredNotifications !== 'function'
    ) {
      return 0;
    }
    const delivered = await PushNotifications.getDeliveredNotifications();
    const list = Array.isArray(delivered?.notifications) ? delivered.notifications : [];
    const matching = list.filter((item) => matchesDeliveredAskQuestionNotification(item, options));
    if (matching.length === 0) return 0;
    await PushNotifications.removeDeliveredNotifications({ notifications: matching });
    return matching.length;
  } catch {
    return 0;
  }
}
