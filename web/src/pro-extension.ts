import type { PluginListenerHandle } from '@capacitor/core';
import { isUiLocale } from '@shared/ui-locale.js';
import {
  buildLiveActivityActiveItems,
  MAX_LIVE_ACTIVITY_ACTIVE_ITEMS,
  MAX_LIVE_ACTIVITY_ID_LENGTH,
  mergeCrossServerActiveBrains,
  normalizeLiveActivityCount,
  sanitizeLiveActivityItem,
  shouldSuppressLiveActivityCompletionAlert,
  shouldSuppressLiveActivityCompletionForPreferences,
  type LiveActivityActiveBrainLike,
  type LiveActivityActiveMainSessionLike,
  type LiveActivityActiveSubSessionLike,
  type LiveActivityActiveTaskLike,
  type LiveActivityCompletionPreferenceParams,
  type LiveActivityContentState,
  type LiveActivityItem,
  type LiveActivityPendingQuestionLike,
  type LiveActivityStage,
  type LiveActivitySwitchTrackerSnapshot,
} from '@shared/live-activity.js';
import { cleanGlobalTaskCardSummary } from '@shared/global-task-mode.js';
import { isNative, isValidServerUrl } from './native.js';

export const IMCODES_PRO_PLUGIN_NAME = 'ImcodesPro';
export const MAX_NATIVE_PRO_ACTIVE_ITEMS = MAX_LIVE_ACTIVITY_ACTIVE_ITEMS;
const POLISH_TIMEOUT_MS = 1500;
const TASK_SUMMARY_TIMEOUT_MS = 8000;
export const TASK_SUMMARY_CACHE_MAX = 128;
const TASK_SUMMARY_MAX_CONCURRENT = 2;
const TASK_SUMMARY_WAIT_QUEUE_MAX = 16;
const TASK_SUMMARY_FAILURE_COOLDOWN_MS = 30_000;
export const LIVE_ACTIVITY_PLUGIN_READ_TIMEOUT_MS = 2500;

export type NativeProLiveActivityStage = LiveActivityStage;
export type NativeProLiveActivityItem = LiveActivityItem;
export type NativeProLiveActivitySnapshot = LiveActivityContentState;
export type NativeProActiveMainSessionLike = LiveActivityActiveMainSessionLike;
export type NativeProActiveSubSessionLike = LiveActivityActiveSubSessionLike;
export type NativeProPendingQuestionLike = LiveActivityPendingQuestionLike;
export type NativeProActiveBrainLike = LiveActivityActiveBrainLike;
export type NativeProActiveTaskLike = LiveActivityActiveTaskLike;

export interface NativeProLiveActivityTokenPayload {
  updateToken?: string | null;
  pushToStartToken?: string | null;
  token?: string | null;
  tokenKind?: 'pushToStart' | 'push_to_start' | 'update' | string | null;
  valid?: boolean | null;
  invalidated?: boolean | null;
  bundleId?: string | null;
  locale?: string | null;
}

export interface NormalizedNativeProLiveActivityTokens {
  updateToken?: string;
  pushToStartToken?: string;
  updateTokenCleared?: boolean;
  pushToStartTokenCleared?: boolean;
  bundleId?: string;
  locale?: string;
}

export type NativeProEventName =
  | 'proEntitlementChanged'
  | 'proOpenVoice'
  | 'proOpenSession'
  | 'proOpenTask'
  | 'liveActivityToken'
  | 'liveActivityPreferencesChanged';

export type NativeProEventPayload =
  | { event: 'proEntitlementChanged'; payload?: { unlocked?: boolean; active?: boolean; trialEligible?: boolean; verified?: boolean } }
  | { event: 'proOpenVoice'; payload?: { serverId?: string; sessionName?: string } }
  | { event: 'proOpenSession'; payload?: { serverId?: string; sessionName?: string; label?: string } }
  | { event: 'proOpenTask'; payload?: { taskId?: string; serverId?: string; sessionName?: string } }
  | { event: 'liveActivityToken'; payload?: NativeProLiveActivityTokenPayload }
  | { event: 'liveActivityPreferencesChanged'; payload: { mainSessionsOnly: boolean } };

export const buildNativeProActiveItems = buildLiveActivityActiveItems;
export {
  mergeCrossServerActiveBrains,
  shouldSuppressLiveActivityCompletionAlert,
  shouldSuppressLiveActivityCompletionForPreferences,
  type LiveActivityCompletionPreferenceParams,
  type LiveActivitySwitchTrackerSnapshot,
};

export function shouldSkipNativeProLiveActivityUpdate(
  selectedServerId: string | null | undefined,
  sessionsLoaded: boolean,
): boolean {
  return Boolean(selectedServerId?.trim()) && !sessionsLoaded;
}

export type NativeProHapticKind = 'success' | 'warning' | 'step';

export interface NativeProPolishContext {
  language?: string;
  project?: string;
  hotwords?: string[];
}

export interface NativeProLiveOverviewItemInput {
  key?: string;
  taskId?: string;
  serverId?: string;
  serverName?: string;
  sessionName?: string;
  label: string;
  state: string;
  stage?: string;
  round?: number;
  isAbnormal?: boolean;
  detail?: string;
  rawText?: string;
}

export interface NativeProStatus {
  unlocked: boolean;
  isTrialEligible: boolean;
  trialPeriodLabel?: string;
  verified: boolean;
}

export const PRO_UI_OPENED_EVENT = 'imcodes:pro-ui-opened';
export const PRO_ENTITLEMENT_CHANGED_EVENT = 'imcodes:pro-entitlement-changed';

export function resolveProUnlockedFromPayload(
  payload?: { unlocked?: boolean; active?: boolean } | null,
): boolean {
  if (!payload || typeof payload !== 'object') return false;
  if (typeof payload.unlocked === 'boolean') return payload.unlocked;
  if (typeof payload.active === 'boolean') return payload.active;
  return false;
}

export function applyProEntitlementEvent(
  prev: NativeProStatus,
  payload?: { unlocked?: boolean; active?: boolean; trialEligible?: boolean; verified?: boolean } | null,
): NativeProStatus {
  if (!payload || typeof payload !== 'object') return prev;
  const hasExplicitBool = typeof payload.unlocked === 'boolean' || typeof payload.active === 'boolean';
  const hasTrialEligible = typeof payload.trialEligible === 'boolean';
  if (!hasExplicitBool && !hasTrialEligible) return prev;
  const nextUnlocked = hasExplicitBool ? resolveProUnlockedFromPayload(payload) : prev.unlocked;
  return {
    ...prev,
    unlocked: nextUnlocked,
    ...(hasTrialEligible ? { isTrialEligible: payload.trialEligible } : {}),
    // Never infer StoreKit verification without an explicit boolean entitlement.
    verified: hasExplicitBool && payload.verified === true ? true : prev.verified,
  };
}

export interface NativeProPluginContract {
  canAddCustomServer?: (args: { count: number }) => Promise<{ allowed?: boolean; reason?: string }>;
  getProStatus?: () => Promise<{
    unlocked?: boolean;
    active?: boolean;
    isTrialEligible?: boolean;
    trialPeriodLabel?: string;
    verified?: boolean;
  }>;
  openPaywall?: (args: { reason?: string }) => Promise<{ unlocked?: boolean }>;
  openTrialGuide?: (args?: { locale?: string }) => Promise<{ unlocked?: boolean; dismissed?: boolean }>;
  openSettings?: () => Promise<{ opened?: boolean }>;
  syncCustomServers?: (args: { urls: string[] }) => Promise<void>;
  getSyncedCustomServers?: () => Promise<{ urls?: unknown[] }>;
  polishTranscript?: (args: {
    text: string;
    language?: string;
    project?: string;
    hotwords?: string[];
  }) => Promise<{ text?: string; polished?: boolean }>;
  summarizeTaskSummary?: (args: {
    taskId: string;
    title: string;
    rawText: string;
    status?: string;
    round?: number;
    locale?: string;
  }) => Promise<{ summary?: string; summarized?: boolean }>;
  summarizeLiveOverview?: (args: {
    items: Array<NativeProLiveActivityItem | NativeProLiveOverviewItemInput>;
    locale?: string;
    maxSummaryCharacters?: number;
  }) => Promise<{ summary?: string; summarized?: boolean }>;
  updateLiveActivity?: (args: NativeProLiveActivitySnapshot) => Promise<void>;
  dismissResolvedAsk?: (args: {
    serverId: string;
    sessionName: string;
    toolUseId?: string;
    eventId?: string;
    questionEventIdHash?: string;
    resolvedAt?: number;
  }) => Promise<void>;
  getLiveActivityPreferences?: () => Promise<{ mainSessionsOnly?: boolean }>;
  setLiveActivityPreferences?: (args: { mainSessionsOnly: boolean; locale?: string }) => Promise<void>;
  getLiveActivityPushTokens?: () => Promise<NativeProLiveActivityTokenPayload>;
  triggerHapticSignature?: (args: { kind: NativeProHapticKind }) => Promise<void>;
  addListener?: (
    eventName: NativeProEventName,
    listenerFunc: (payload: Record<string, unknown>) => void,
  ) => Promise<PluginListenerHandle> | PluginListenerHandle;
}

interface CapacitorGlobalLike {
  isNativePlatform?: () => boolean;
  Plugins?: Record<string, unknown>;
}

function getNativeProPlugin(): NativeProPluginContract | null {
  try {
    if (!isNative()) return null;
    const cap = (globalThis as { Capacitor?: CapacitorGlobalLike }).Capacitor;
    const plugin = cap?.Plugins?.[IMCODES_PRO_PLUGIN_NAME];
    if (!plugin || typeof plugin !== 'object') return null;
    return plugin as NativeProPluginContract;
  } catch {
    return null;
  }
}

export function hasNativeProPlugin(): boolean {
  return getNativeProPlugin() !== null;
}

export async function dismissNativeProResolvedAsk(args: {
  serverId: string;
  sessionName: string;
  toolUseId?: string;
  eventId?: string;
  questionEventIdHash?: string;
  resolvedAt?: number;
}): Promise<void> {
  const serverId = typeof args.serverId === 'string' ? args.serverId.trim() : '';
  const sessionName = typeof args.sessionName === 'string' ? args.sessionName.trim() : '';
  const toolUseId = typeof args.toolUseId === 'string' && args.toolUseId.trim()
    ? args.toolUseId.trim()
    : undefined;
  const eventId = typeof args.eventId === 'string' && args.eventId.trim()
    ? args.eventId.trim()
    : undefined;
  const questionEventIdHash = typeof args.questionEventIdHash === 'string' && args.questionEventIdHash.trim()
    ? args.questionEventIdHash.trim()
    : undefined;
  if (!serverId || !sessionName || (!toolUseId && !eventId && !questionEventIdHash)) return;
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.dismissResolvedAsk !== 'function') return;
  try {
    await plugin.dismissResolvedAsk({
      serverId,
      sessionName,
      ...(toolUseId ? { toolUseId } : {}),
      ...(eventId ? { eventId } : {}),
      ...(questionEventIdHash ? { questionEventIdHash } : {}),
      ...(typeof args.resolvedAt === 'number' && Number.isFinite(args.resolvedAt) ? { resolvedAt: args.resolvedAt } : {}),
    });
  } catch {
    // Optional plugin cleanup must never throw or block resolution handling.
  }
}

export async function checkCanAddCustomServer(
  customServerCount: number,
): Promise<{ allowed: boolean; reason?: string }> {
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.canAddCustomServer !== 'function') {
    return { allowed: true };
  }
  try {
    const res = await plugin.canAddCustomServer({ count: customServerCount });
    return {
      allowed: res?.allowed !== false,
      ...(typeof res?.reason === 'string' && res.reason.trim() ? { reason: res.reason } : {}),
    };
  } catch {
    return { allowed: true };
  }
}

function emitWindowCustomEvent(eventName: string, detail?: unknown): void {
  try {
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(eventName, detail !== undefined ? { detail } : undefined));
    }
  } catch {
    // Ignore non-browser environments.
  }
}

let cachedProUnlockedState: { plugin: NativeProPluginContract | null; unlocked: boolean | null } = {
  plugin: null,
  unlocked: null,
};
let entitlementStateGeneration = 0;
let entitlementCacheListenerAttached = false;
const activePrewarmControllers = new Set<AbortController>();

function abortActivePrewarms(): void {
  for (const controller of [...activePrewarmControllers]) {
    try {
      controller.abort();
    } catch {
      // Isolate abort listener errors.
    }
  }
  activePrewarmControllers.clear();
}

function ensureEntitlementCacheListener(): void {
  if (entitlementCacheListenerAttached || typeof window === 'undefined') return;
  entitlementCacheListenerAttached = true;
  window.addEventListener(PRO_ENTITLEMENT_CHANGED_EVENT, (event: Event) => {
    entitlementStateGeneration += 1;
    const detail = (event as CustomEvent<{ unlocked?: boolean; active?: boolean } | null | undefined>).detail;
    const plugin = getNativeProPlugin();
    if (!plugin) {
      cachedProUnlockedState = { plugin: null, unlocked: false };
      abortActivePrewarms();
      return;
    }
    if (detail && (typeof detail.unlocked === 'boolean' || typeof detail.active === 'boolean')) {
      const unlocked = resolveProUnlockedFromPayload(detail);
      cachedProUnlockedState = { plugin, unlocked };
      if (!unlocked) abortActivePrewarms();
    } else {
      cachedProUnlockedState = { plugin, unlocked: null };
      abortActivePrewarms();
    }
  });
}

export function isNativeProUnlockedCached(): boolean | null {
  ensureEntitlementCacheListener();
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.getProStatus !== 'function') return false;
  return cachedProUnlockedState.plugin === plugin ? cachedProUnlockedState.unlocked : null;
}

export async function isNativeProUnlocked(): Promise<boolean> {
  ensureEntitlementCacheListener();
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.getProStatus !== 'function') {
    cachedProUnlockedState = { plugin: null, unlocked: false };
    return false;
  }
  const reqGen = entitlementStateGeneration;
  if (cachedProUnlockedState.plugin === plugin && cachedProUnlockedState.unlocked !== null) {
    return cachedProUnlockedState.unlocked;
  }
  const status = await getNativeProStatus();
  if (getNativeProPlugin() !== plugin) return false;
  if (entitlementStateGeneration !== reqGen) {
    return cachedProUnlockedState.plugin === plugin && cachedProUnlockedState.unlocked === true;
  }
  return cachedProUnlockedState.plugin === plugin ? cachedProUnlockedState.unlocked === true : status.unlocked;
}

export async function getNativeProStatus(): Promise<NativeProStatus> {
  ensureEntitlementCacheListener();
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.getProStatus !== 'function') {
    cachedProUnlockedState = { plugin: null, unlocked: false };
    return { unlocked: false, isTrialEligible: false, verified: false };
  }
  const requestPlugin = plugin;
  const requestGen = entitlementStateGeneration;
  try {
    const res = await plugin.getProStatus();
    if (getNativeProPlugin() !== requestPlugin || entitlementStateGeneration !== requestGen) {
      const stillUnlocked = cachedProUnlockedState.plugin === requestPlugin && cachedProUnlockedState.unlocked === true;
      return { unlocked: stillUnlocked, isTrialEligible: false, verified: false };
    }
    if (!res || typeof res !== 'object') {
      cachedProUnlockedState = { plugin: requestPlugin, unlocked: false };
      return { unlocked: false, isTrialEligible: false, verified: false };
    }
    // Fail closed when neither unlocked nor active is an explicit boolean (e.g. `{ verified: true }`).
    const hasExplicitBool = typeof res.unlocked === 'boolean' || typeof res.active === 'boolean';
    if (!hasExplicitBool) {
      cachedProUnlockedState = { plugin: requestPlugin, unlocked: false };
      return { unlocked: false, isTrialEligible: false, verified: false };
    }
    const unlocked = resolveProUnlockedFromPayload(res);
    cachedProUnlockedState = { plugin: requestPlugin, unlocked };
    if (!unlocked) abortActivePrewarms();
    const verified = res.verified === true;
    const isTrialEligible = res.isTrialEligible === true;
    const trialPeriodLabel = typeof res.trialPeriodLabel === 'string' && res.trialPeriodLabel.trim()
      ? res.trialPeriodLabel.trim()
      : undefined;
    return {
      unlocked,
      isTrialEligible,
      ...(trialPeriodLabel ? { trialPeriodLabel } : {}),
      verified,
    };
  } catch {
    return { unlocked: false, isTrialEligible: false, verified: false };
  }
}

export async function openNativeProPaywall(reason: string): Promise<{ unlocked?: boolean }> {
  emitWindowCustomEvent(PRO_UI_OPENED_EVENT, { kind: 'paywall', reason });
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.openPaywall !== 'function') {
    return {};
  }
  try {
    const res = await plugin.openPaywall({ reason });
    if (typeof res?.unlocked === 'boolean') {
      emitWindowCustomEvent(PRO_ENTITLEMENT_CHANGED_EVENT, { unlocked: res.unlocked, active: res.unlocked });
      return { unlocked: res.unlocked };
    }
    return {};
  } catch {
    return {};
  }
}

export async function openNativeProTrialGuide(
  locale?: string,
): Promise<{ unlocked?: boolean; dismissed?: boolean }> {
  emitWindowCustomEvent(PRO_UI_OPENED_EVENT, { kind: 'trial_guide' });
  const plugin = getNativeProPlugin();
  if (!plugin) return {};
  const cleanLocale = normalizeOptionalLocale(locale) ?? resolveAppPreferredLiveActivityLocale();
  try {
    if (typeof plugin.openTrialGuide === 'function') {
      const res = await plugin.openTrialGuide(cleanLocale ? { locale: cleanLocale } : {});
      const out: { unlocked?: boolean; dismissed?: boolean } = {};
      if (typeof res?.unlocked === 'boolean') {
        out.unlocked = res.unlocked;
        emitWindowCustomEvent(PRO_ENTITLEMENT_CHANGED_EVENT, { unlocked: res.unlocked, active: res.unlocked });
      }
      if (typeof res?.dismissed === 'boolean') {
        out.dismissed = res.dismissed;
      }
      return out;
    }
    if (typeof plugin.openPaywall === 'function') {
      const res = await plugin.openPaywall({ reason: 'trial_onboarding' });
      if (typeof res?.unlocked === 'boolean') {
        emitWindowCustomEvent(PRO_ENTITLEMENT_CHANGED_EVENT, { unlocked: res.unlocked, active: res.unlocked });
        return { unlocked: res.unlocked };
      }
    }
    return {};
  } catch {
    return {};
  }
}

export async function openNativeProSettings(): Promise<boolean> {
  emitWindowCustomEvent(PRO_UI_OPENED_EVENT, { kind: 'settings' });
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.openSettings !== 'function') {
    return false;
  }
  try {
    const res = await plugin.openSettings();
    return res?.opened !== false;
  } catch {
    return false;
  }
}

function normalizeValidServerUrls(urls: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const valid: string[] = [];
  for (const item of urls) {
    if (typeof item !== 'string') continue;
    const normalized = item.trim().replace(/\/+$/, '');
    if (!normalized || seen.has(normalized) || !isValidServerUrl(normalized)) continue;
    seen.add(normalized);
    valid.push(normalized);
  }
  return valid;
}

export async function syncCustomServersToNativePro(urls: readonly string[]): Promise<void> {
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.syncCustomServers !== 'function') return;
  try {
    await plugin.syncCustomServers({ urls: normalizeValidServerUrls(urls) });
  } catch {
    // Optional extension bridge must fail open.
  }
}

export async function readSyncedCustomServersFromNativePro(): Promise<string[]> {
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.getSyncedCustomServers !== 'function') return [];
  try {
    const res = await plugin.getSyncedCustomServers();
    return Array.isArray(res?.urls) ? normalizeValidServerUrls(res.urls) : [];
  } catch {
    return [];
  }
}

export async function polishTranscriptViaNativePro(
  text: string,
  context?: NativeProPolishContext,
): Promise<string> {
  if (!text.trim()) return text;
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.polishTranscript !== 'function') return text;

  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const result = await Promise.race([
      plugin.polishTranscript({
        text,
        ...(context?.language ? { language: context.language } : {}),
        ...(context?.project ? { project: context.project } : {}),
        ...(Array.isArray(context?.hotwords) && context.hotwords.length > 0
          ? { hotwords: context.hotwords }
          : {}),
      }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), POLISH_TIMEOUT_MS);
      }),
    ]);
    if (result && typeof result.text === 'string' && result.text.trim()) {
      return result.text;
    }
    return text;
  } catch {
    return text;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export interface NativeProTaskSummaryArgs {
  taskId: string;
  title: string;
  rawText: string;
  status?: string;
  round?: number;
  locale?: string;
}

export interface NativeProTaskSummaryResult {
  summary: string;
  summarized: boolean;
}

export type NativeProSummaryPriority = 'high' | 'low';

export interface NativeProTaskSummaryCallOptions {
  signal?: AbortSignal;
  shouldStart?: () => boolean;
  /** Optional hook invoked right before native execution starts after acquiring a slot. */
  onStart?: () => void;
  /** Share Task Mode's strict 1-in-flight serial slot pool across card calls. */
  serial?: boolean;
  /** Scheduling priority inside the wait queue ('high' jumps ahead of queued 'low' items; default 'high'). */
  priority?: NativeProSummaryPriority;
  /** Keep a cancellable (AbortSignal-backed) waiter queued until slot release or abort instead of expiring on wait timeout. */
  waitForSlotUntilAborted?: boolean;
}

export interface NativeProLiveOverviewCallOptions extends NativeProTaskSummaryCallOptions {
  maxSummaryCharacters?: number;
  /** Use Task Mode's dedicated 1-in-flight serial slot pool for Live Overview (independent of card pool). */
  serialOverview?: boolean;
}

interface TaskSummaryWaiter {
  priority: NativeProSummaryPriority;
  onGranted: () => void;
  onCancel: () => void;
  isCancelled: () => boolean;
}

interface InFlightSummarySubscriber {
  isWanted: () => boolean;
}

interface InFlightSummaryEntry {
  promise: Promise<NativeProTaskSummaryResult>;
  subscribers: Set<InFlightSummarySubscriber>;
  hasActiveSubscriber: () => boolean;
  cancelQueuedWaiter?: () => void;
}

interface TaskSummarySlotPool {
  plugin: NativeProPluginContract | null;
  disposed: boolean;
  activeCount: number;
  maxConcurrent: number;
  waitQueue: TaskSummaryWaiter[];
}

interface TaskSummaryScope extends TaskSummarySlotPool {
  cache: Map<string, string>;
  cooldown: Map<string, number>;
  inFlight: Map<string, InFlightSummaryEntry>;
  nativeInFlight: Set<string>;
}

function createSlotPool(
  plugin: NativeProPluginContract | null = null,
  maxConcurrent: number = TASK_SUMMARY_MAX_CONCURRENT,
): TaskSummarySlotPool {
  return {
    plugin,
    disposed: false,
    activeCount: 0,
    maxConcurrent,
    waitQueue: [],
  };
}

function createTaskSummaryScope(plugin: NativeProPluginContract | null = null): TaskSummaryScope {
  return {
    ...createSlotPool(plugin, TASK_SUMMARY_MAX_CONCURRENT),
    cache: new Map<string, string>(),
    cooldown: new Map<string, number>(),
    inFlight: new Map<string, InFlightSummaryEntry>(),
    nativeInFlight: new Set<string>(),
  };
}

let taskSummaryScope: TaskSummaryScope = createTaskSummaryScope(null);
let liveOverviewScope: TaskSummaryScope = createTaskSummaryScope(null);
let taskModeSerialPool: TaskSummarySlotPool = createSlotPool(null, 1);
let taskModeOverviewSerialPool: TaskSummarySlotPool = createSlotPool(null, 1);
const taskSummaryCacheListeners = new Set<() => void>();
const taskSummaryResetHooks = new Set<() => void>();

export function registerNativeProTaskSummaryResetHook(fn: () => void): void {
  taskSummaryResetHooks.add(fn);
}

function notifyTaskSummaryCacheListeners(): void {
  for (const listener of [...taskSummaryCacheListeners]) {
    try {
      listener();
    } catch {
      // Isolate listener errors.
    }
  }
}

function fnv1aHex(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + (i & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export function buildTaskSummaryFingerprint(args: NativeProTaskSummaryArgs): string {
  const raw = typeof args.rawText === 'string' ? args.rawText.trim() : '';
  const title = typeof args.title === 'string' ? args.title.trim() : '';
  const status = typeof args.status === 'string' ? args.status.trim() : '';
  const locale = typeof args.locale === 'string' ? args.locale.trim() : '';
  const round = typeof args.round === 'number' && Number.isFinite(args.round) ? Math.floor(args.round) : 0;
  return `${args.taskId}\u001f${status}\u001f${round}\u001f${locale}\u001f${fnv1aHex(title)}\u001f${fnv1aHex(raw)}`;
}

function setBoundedMapEntry<V>(map: Map<string, V>, key: string, value: V, maxSize: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function disposeSlotPool(pool: TaskSummarySlotPool, maxConcurrent: number): TaskSummarySlotPool {
  pool.disposed = true;
  const queued = pool.waitQueue.splice(0, pool.waitQueue.length);
  for (const waiter of queued) {
    waiter.onCancel();
  }
  return createSlotPool(null, maxConcurrent);
}

function disposeSummaryScope(scope: TaskSummaryScope): TaskSummaryScope {
  scope.disposed = true;
  const queued = scope.waitQueue.splice(0, scope.waitQueue.length);
  for (const waiter of queued) {
    waiter.onCancel();
  }
  return createTaskSummaryScope(null);
}

function clearTaskSummaryState(): void {
  taskSummaryScope = disposeSummaryScope(taskSummaryScope);
  liveOverviewScope = disposeSummaryScope(liveOverviewScope);
  taskModeSerialPool = disposeSlotPool(taskModeSerialPool, 1);
  taskModeOverviewSerialPool = disposeSlotPool(taskModeOverviewSerialPool, 1);
  taskSummaryCacheListeners.clear();
  entitlementStateGeneration += 1;
  cachedProUnlockedState = { plugin: null, unlocked: null };
  abortActivePrewarms();
  for (const hook of taskSummaryResetHooks) {
    try {
      hook();
    } catch {
      // Isolate test reset hooks.
    }
  }
}

export function resetNativeProTaskSummaryCacheForTesting(): void {
  clearTaskSummaryState();
}

function ensureTaskSummaryPluginScope(plugin: NativeProPluginContract | null): TaskSummaryScope {
  if (plugin === taskSummaryScope.plugin) return taskSummaryScope;
  taskSummaryScope = disposeSummaryScope(taskSummaryScope);
  taskSummaryScope.plugin = plugin;
  return taskSummaryScope;
}

function ensureLiveOverviewPluginScope(plugin: NativeProPluginContract | null): TaskSummaryScope {
  if (plugin === liveOverviewScope.plugin) return liveOverviewScope;
  liveOverviewScope = disposeSummaryScope(liveOverviewScope);
  liveOverviewScope.plugin = plugin;
  return liveOverviewScope;
}

function ensureTaskModeSerialPool(plugin: NativeProPluginContract | null): TaskSummarySlotPool {
  if (plugin === taskModeSerialPool.plugin) return taskModeSerialPool;
  taskModeSerialPool = disposeSlotPool(taskModeSerialPool, 1);
  taskModeSerialPool.plugin = plugin;
  return taskModeSerialPool;
}

function ensureTaskModeOverviewSerialPool(plugin: NativeProPluginContract | null): TaskSummarySlotPool {
  if (plugin === taskModeOverviewSerialPool.plugin) return taskModeOverviewSerialPool;
  taskModeOverviewSerialPool = disposeSlotPool(taskModeOverviewSerialPool, 1);
  taskModeOverviewSerialPool.plugin = plugin;
  return taskModeOverviewSerialPool;
}

function releaseTaskSummarySlot(pool: TaskSummarySlotPool): void {
  pool.activeCount = Math.max(0, pool.activeCount - 1);
  if (pool.disposed) return;
  while (pool.activeCount < pool.maxConcurrent && pool.waitQueue.length > 0) {
    const next = pool.waitQueue.shift();
    if (!next) break;
    if (next.isCancelled()) {
      next.onCancel();
      continue;
    }
    pool.activeCount += 1;
    next.onGranted();
  }
}

type SlotAcquireOutcome = 'acquired' | 'cancelled' | 'rejected';

function enqueueTaskSummaryWaiter(pool: TaskSummarySlotPool, waiter: TaskSummaryWaiter): void {
  if (waiter.priority === 'high') {
    const firstLowIdx = pool.waitQueue.findIndex((item) => item.priority === 'low');
    if (firstLowIdx >= 0) {
      pool.waitQueue.splice(firstLowIdx, 0, waiter);
      return;
    }
  }
  pool.waitQueue.push(waiter);
}

function acquireTaskSummarySlot(
  pool: TaskSummarySlotPool,
  timeoutMs: number,
  options?: {
    priority?: NativeProSummaryPriority;
    waitForSlotUntilAborted?: boolean;
    isCancelled?: () => boolean;
    setCancelHook?: (fn: (() => void) | undefined) => void;
  },
): Promise<SlotAcquireOutcome> {
  const priority: NativeProSummaryPriority = options?.priority ?? 'high';
  const waitUntilAborted = options?.waitForSlotUntilAborted === true;
  if (pool.disposed || options?.isCancelled?.()) {
    return Promise.resolve('cancelled');
  }
  if (pool.activeCount < pool.maxConcurrent) {
    pool.activeCount += 1;
    return Promise.resolve('acquired');
  }
  if (!waitUntilAborted && timeoutMs <= 0) {
    return Promise.resolve('rejected');
  }
  if (pool.waitQueue.length >= TASK_SUMMARY_WAIT_QUEUE_MAX) {
    if (priority !== 'high') {
      return Promise.resolve('rejected');
    }
    // Evict the tail low-priority waiter so queued low-priority backlog never starves high-priority work.
    let lastLowIdx = -1;
    for (let i = pool.waitQueue.length - 1; i >= 0; i -= 1) {
      if (pool.waitQueue[i]?.priority === 'low') {
        lastLowIdx = i;
        break;
      }
    }
    if (lastLowIdx < 0) {
      return Promise.resolve('rejected');
    }
    const [evicted] = pool.waitQueue.splice(lastLowIdx, 1);
    evicted?.onCancel();
  }
  return new Promise<SlotAcquireOutcome>((resolve) => {
    let settled = false;
    let waitTimer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      options?.setCancelHook?.(undefined);
      if (waitTimer !== null) {
        clearTimeout(waitTimer);
        waitTimer = null;
      }
      const idx = pool.waitQueue.indexOf(waiter);
      if (idx >= 0) pool.waitQueue.splice(idx, 1);
    };
    const waiter: TaskSummaryWaiter = {
      priority,
      isCancelled: () => pool.disposed || Boolean(options?.isCancelled?.()),
      onGranted: () => {
        if (settled) {
          releaseTaskSummarySlot(pool);
          return;
        }
        settled = true;
        cleanup();
        resolve('acquired');
      },
      onCancel: () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve('cancelled');
      },
    };
    options?.setCancelHook?.(() => {
      waiter.onCancel();
    });
    if (!waitUntilAborted) {
      waitTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve('rejected');
      }, timeoutMs);
    }
    enqueueTaskSummaryWaiter(pool, waiter);
  });
}

export function isNativeProTaskSummarySupported(): boolean {
  const plugin = getNativeProPlugin();
  return Boolean(plugin && typeof plugin.summarizeTaskSummary === 'function');
}

export function getCachedNativeProTaskSummary(args: NativeProTaskSummaryArgs): string | null {
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.summarizeTaskSummary !== 'function') return null;
  const scope = ensureTaskSummaryPluginScope(plugin);
  const key = buildTaskSummaryFingerprint(args);
  const hit = scope.cache.get(key);
  if (hit === undefined) return null;
  setBoundedMapEntry(scope.cache, key, hit, TASK_SUMMARY_CACHE_MAX);
  return hit;
}

async function runCachedNativeProSummary(
  scope: TaskSummaryScope,
  key: string,
  fallbackText: string,
  invokeNative: () => Promise<{ summary?: string; summarized?: boolean } | null | undefined>,
  options?: NativeProTaskSummaryCallOptions,
): Promise<NativeProTaskSummaryResult> {
  const cached = scope.cache.get(key);
  if (cached !== undefined) {
    setBoundedMapEntry(scope.cache, key, cached, TASK_SUMMARY_CACHE_MAX);
    return { summary: cached, summarized: true };
  }

  const isCallerWanted = (): boolean => (
    !options?.signal?.aborted && (options?.shouldStart ? options.shouldStart() : true)
  );
  if (!isCallerWanted()) {
    return { summary: fallbackText, summarized: false };
  }

  const subscriber: InFlightSummarySubscriber = { isWanted: isCallerWanted };
  const existing = scope.inFlight.get(key);
  if (existing) {
    existing.subscribers.add(subscriber);
    const onAbort = () => {
      if (!existing.hasActiveSubscriber()) {
        existing.cancelQueuedWaiter?.();
        if (!scope.nativeInFlight.has(key) && scope.inFlight.get(key) === existing) {
          scope.inFlight.delete(key);
        }
      }
    };
    options?.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      return await existing.promise;
    } finally {
      options?.signal?.removeEventListener('abort', onAbort);
      existing.subscribers.delete(subscriber);
    }
  }

  // Keep same-fingerprint single-flight aligned with real native execution lifetime, even after JS timeout/cooldown.
  if (scope.nativeInFlight.has(key)) {
    return { summary: fallbackText, summarized: false };
  }

  const cooldownUntil = scope.cooldown.get(key);
  if (cooldownUntil !== undefined) {
    if (Date.now() < cooldownUntil) {
      return { summary: fallbackText, summarized: false };
    }
    scope.cooldown.delete(key);
  }

  const deadline = Date.now() + TASK_SUMMARY_TIMEOUT_MS;
  const entry: InFlightSummaryEntry = {
    promise: Promise.resolve({ summary: fallbackText, summarized: false }),
    subscribers: new Set([subscriber]),
    hasActiveSubscriber: () => Array.from(entry.subscribers).some((s) => s.isWanted()),
  };
  const onAbort = () => {
    if (!entry.hasActiveSubscriber()) {
      entry.cancelQueuedWaiter?.();
      if (!scope.nativeInFlight.has(key) && scope.inFlight.get(key) === entry) {
        scope.inFlight.delete(key);
      }
    }
  };
  options?.signal?.addEventListener('abort', onAbort, { once: true });

  const priority: NativeProSummaryPriority = options?.priority ?? 'high';
  const waitForSlotUntilAborted = options?.waitForSlotUntilAborted === true && Boolean(options?.signal);
  const slotPool: TaskSummarySlotPool = options?.serial
    ? ensureTaskModeSerialPool(scope.plugin)
    : (options as NativeProLiveOverviewCallOptions | undefined)?.serialOverview
      ? ensureTaskModeOverviewSerialPool(scope.plugin)
      : scope;

  const promise = (async (): Promise<NativeProTaskSummaryResult> => {
    let slotOutcome: SlotAcquireOutcome;
    if (scope.disposed || slotPool.disposed || !entry.hasActiveSubscriber()) {
      slotOutcome = 'cancelled';
    } else if (slotPool.activeCount < slotPool.maxConcurrent) {
      slotPool.activeCount += 1;
      slotOutcome = 'acquired';
    } else {
      slotOutcome = await acquireTaskSummarySlot(slotPool, deadline - Date.now(), {
        priority,
        waitForSlotUntilAborted,
        isCancelled: () => scope.disposed || !entry.hasActiveSubscriber(),
        setCancelHook: (fn) => {
          entry.cancelQueuedWaiter = fn;
        },
      });
    }
    if (slotOutcome !== 'acquired' || scope.disposed || slotPool.disposed || !entry.hasActiveSubscriber()) {
      if (slotOutcome === 'acquired') releaseTaskSummarySlot(slotPool);
      // Stale/aborted queued items never invoke native and never write cooldown so re-entering viewport stays immediate.
      // High-priority callers that timed out waiting on an occupied slot also skip cooldown so they can retry once free.
      if (slotOutcome === 'rejected' && priority !== 'high' && !scope.disposed && entry.hasActiveSubscriber()) {
        setBoundedMapEntry(scope.cooldown, key, Date.now() + TASK_SUMMARY_FAILURE_COOLDOWN_MS, TASK_SUMMARY_CACHE_MAX);
      }
      return { summary: fallbackText, summarized: false };
    }

    scope.nativeInFlight.add(key);
    try {
      options?.onStart?.();
    } catch {
      // Isolate lifecycle hook errors.
    }
    let rawCallPromise: Promise<{ summary?: string; summarized?: boolean } | null | undefined>;
    try {
      rawCallPromise = Promise.resolve(invokeNative());
    } catch (err) {
      rawCallPromise = Promise.reject(err);
    }

    // Slot ownership and same-key single-flight stay bound to the real native promise settlement.
    const nativeExecution = rawCallPromise.finally(() => {
      scope.nativeInFlight.delete(key);
      releaseTaskSummarySlot(slotPool);
    });
    void nativeExecution.catch(() => undefined);

    // Grant the acquired native execution its own full timeout budget so waiting on an earlier low-priority call never starves it.
    const remainingMs = TASK_SUMMARY_TIMEOUT_MS;
    let uiTimedOut = false;
    let uiTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      const outcome = await Promise.race([
        nativeExecution.then(
          (res) => ({ kind: 'done' as const, res }),
          () => ({ kind: 'error' as const }),
        ),
        new Promise<{ kind: 'timeout' }>((resolve) => {
          uiTimer = setTimeout(() => {
            uiTimedOut = true;
            resolve({ kind: 'timeout' });
          }, remainingMs);
        }),
      ]);
      if (outcome.kind === 'done') {
        const aiText = outcome.res?.summarized === true && typeof outcome.res.summary === 'string'
          ? outcome.res.summary.trim()
          : '';
        if (!uiTimedOut && !scope.disposed && aiText) {
          scope.cooldown.delete(key);
          setBoundedMapEntry(scope.cache, key, aiText, TASK_SUMMARY_CACHE_MAX);
          if (scope === taskSummaryScope) notifyTaskSummaryCacheListeners();
          return { summary: aiText, summarized: true };
        }
      }
      // Only record cooldown when an active, uncancelled consumer still awaited this result.
      if (!scope.disposed && entry.hasActiveSubscriber()) {
        setBoundedMapEntry(scope.cooldown, key, Date.now() + TASK_SUMMARY_FAILURE_COOLDOWN_MS, TASK_SUMMARY_CACHE_MAX);
      }
      return { summary: fallbackText, summarized: false };
    } finally {
      if (uiTimer !== null) clearTimeout(uiTimer);
    }
  })();

  entry.promise = promise;
  scope.inFlight.set(key, entry);
  try {
    return await promise;
  } finally {
    options?.signal?.removeEventListener('abort', onAbort);
    entry.subscribers.delete(subscriber);
    if (scope.inFlight.get(key) === entry) {
      scope.inFlight.delete(key);
    }
  }
}

/**
 * Summarize a Task Mode card snippet through the optional native Pro on-device
 * AI bridge with content-addressed LRU caching, single-flight deduplication,
 * bounded concurrency and cancellable wait queue, and fail-open fallback to the cleaned text.
 */
export async function summarizeTaskSummaryViaNativePro(
  args: NativeProTaskSummaryArgs,
  options?: NativeProTaskSummaryCallOptions,
): Promise<NativeProTaskSummaryResult> {
  const cleanedFallback = cleanGlobalTaskCardSummary(args.rawText);
  if (!cleanedFallback) return { summary: '', summarized: false };
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.summarizeTaskSummary !== 'function') {
    return { summary: cleanedFallback, summarized: false };
  }
  const scope = ensureTaskSummaryPluginScope(plugin);
  const key = buildTaskSummaryFingerprint(args);
  const summarizeFn = plugin.summarizeTaskSummary.bind(plugin);
  return runCachedNativeProSummary(scope, key, cleanedFallback, () => summarizeFn({
    taskId: args.taskId,
    title: args.title,
    rawText: args.rawText,
    ...(args.status ? { status: args.status } : {}),
    ...(typeof args.round === 'number' ? { round: args.round } : {}),
    ...(args.locale ? { locale: args.locale } : {}),
  }), options);
}

export function subscribeNativeProTaskSummaryCache(listener: () => void): () => void {
  taskSummaryCacheListeners.add(listener);
  return () => {
    taskSummaryCacheListeners.delete(listener);
  };
}

export type NativeProPrewarmOutcome = 'cached' | 'summarized' | 'failed' | 'aborted';

export interface NativeProPrewarmOptions {
  signal?: AbortSignal;
  shouldStart?: () => boolean;
  onSettled?: (outcome: NativeProPrewarmOutcome) => void;
}

function isDocumentHiddenForSummary(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

function dispatchPrewarmForPlugin(
  args: NativeProTaskSummaryArgs,
  plugin: NativeProPluginContract,
  reqGen: number,
  options?: NativeProPrewarmOptions,
): void {
  if (
    isDocumentHiddenForSummary()
    || options?.signal?.aborted
    || (options?.shouldStart && !options.shouldStart())
    || getNativeProPlugin() !== plugin
    || entitlementStateGeneration !== reqGen
    || cachedProUnlockedState.plugin !== plugin
    || cachedProUnlockedState.unlocked !== true
  ) {
    options?.onSettled?.('aborted');
    return;
  }
  const scope = ensureTaskSummaryPluginScope(plugin);
  const key = buildTaskSummaryFingerprint(args);
  if (scope.cache.has(key)) {
    options?.onSettled?.('cached');
    return;
  }
  if (scope.nativeInFlight.has(key) && !scope.inFlight.has(key)) {
    options?.onSettled?.('aborted');
    return;
  }
  const cooldownUntil = scope.cooldown.get(key);
  if (cooldownUntil !== undefined) {
    if (Date.now() < cooldownUntil) {
      options?.onSettled?.('failed');
      return;
    }
    scope.cooldown.delete(key);
  }
  const controller = new AbortController();
  const forwardAbort = () => controller.abort();
  options?.signal?.addEventListener('abort', forwardAbort, { once: true });
  activePrewarmControllers.add(controller);
  void summarizeTaskSummaryViaNativePro(args, {
    serial: true,
    priority: 'high',
    signal: controller.signal,
    shouldStart: () => (
      !controller.signal.aborted
      && !isDocumentHiddenForSummary()
      && getNativeProPlugin() === plugin
      && entitlementStateGeneration === reqGen
      && cachedProUnlockedState.plugin === plugin
      && cachedProUnlockedState.unlocked === true
      && (options?.shouldStart ? options.shouldStart() : true)
    ),
  }).then((res) => {
    if (controller.signal.aborted || options?.signal?.aborted) {
      options?.onSettled?.('aborted');
    } else if (res.summarized || scope.cache.has(key)) {
      options?.onSettled?.('summarized');
    } else if (isDocumentHiddenForSummary() || (options?.shouldStart && !options.shouldStart())) {
      options?.onSettled?.('aborted');
    } else {
      options?.onSettled?.('failed');
    }
  }, () => {
    options?.onSettled?.(controller.signal.aborted || options?.signal?.aborted ? 'aborted' : 'failed');
  }).finally(() => {
    options?.signal?.removeEventListener('abort', forwardAbort);
    activePrewarmControllers.delete(controller);
  });
}

export function prewarmNativeProTaskSummary(
  args: NativeProTaskSummaryArgs,
  options?: NativeProPrewarmOptions,
): void {
  const cleaned = cleanGlobalTaskCardSummary(args.rawText);
  if (!cleaned) {
    options?.onSettled?.('cached');
    return;
  }
  if (isDocumentHiddenForSummary() || options?.signal?.aborted || (options?.shouldStart && !options.shouldStart())) {
    options?.onSettled?.('aborted');
    return;
  }
  ensureEntitlementCacheListener();
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.summarizeTaskSummary !== 'function') {
    options?.onSettled?.('failed');
    return;
  }
  if (cachedProUnlockedState.plugin === plugin && cachedProUnlockedState.unlocked === false) {
    options?.onSettled?.('failed');
    return;
  }
  const reqGen = entitlementStateGeneration;
  if (cachedProUnlockedState.plugin === plugin && cachedProUnlockedState.unlocked === true) {
    dispatchPrewarmForPlugin(args, plugin, reqGen, options);
    return;
  }
  void isNativeProUnlocked().then((unlocked) => {
    if (!unlocked) {
      options?.onSettled?.('failed');
      return;
    }
    if (
      isDocumentHiddenForSummary()
      || options?.signal?.aborted
      || (options?.shouldStart && !options.shouldStart())
      || getNativeProPlugin() !== plugin
      || entitlementStateGeneration !== reqGen
    ) {
      options?.onSettled?.('aborted');
      return;
    }
    dispatchPrewarmForPlugin(args, plugin, reqGen, options);
  }).catch(() => {
    options?.onSettled?.('failed');
  });
}

export function buildLiveOverviewFingerprint(
  items: ReadonlyArray<NativeProLiveActivityItem | NativeProLiveOverviewItemInput>,
  locale?: string,
): string {
  const cleanLocale = typeof locale === 'string' ? locale.trim() : '';
  const serialized = JSON.stringify(
    items.map((item) => ({
      key: 'key' in item && typeof item.key === 'string' ? item.key.trim() : '',
      taskId: 'taskId' in item && typeof item.taskId === 'string' ? item.taskId.trim() : '',
      serverId: 'serverId' in item && typeof item.serverId === 'string' ? item.serverId.trim() : '',
      serverName: 'serverName' in item && typeof item.serverName === 'string' ? item.serverName.trim() : '',
      sessionName: 'sessionName' in item && typeof item.sessionName === 'string' ? item.sessionName.trim() : '',
      label: typeof item.label === 'string' ? item.label.trim() : '',
      badge: 'badge' in item && typeof item.badge === 'string' ? item.badge.trim() : '',
      colorHex: 'colorHex' in item && typeof item.colorHex === 'string' ? item.colorHex.trim() : '',
      state: typeof item.state === 'string' ? item.state.trim() : '',
      stage: 'stage' in item && typeof item.stage === 'string' ? item.stage.trim() : '',
      round: 'round' in item && typeof item.round === 'number' && Number.isFinite(item.round) ? Math.floor(item.round) : null,
      isAbnormal: 'isAbnormal' in item ? item.isAbnormal === true : false,
      startedAt: 'startedAt' in item && typeof item.startedAt === 'number' && Number.isFinite(item.startedAt) ? item.startedAt : null,
      detail: 'detail' in item && typeof item.detail === 'string' ? item.detail.trim() : '',
      rawText: 'rawText' in item && typeof item.rawText === 'string' ? item.rawText.trim() : '',
    })),
  );
  return `live-overview\u001f${cleanLocale}\u001f${fnv1aHex(serialized)}`;
}

export function isNativeProLiveOverviewSupported(): boolean {
  const plugin = getNativeProPlugin();
  return Boolean(plugin && typeof plugin.summarizeLiveOverview === 'function');
}

export function getCachedNativeProLiveOverview(
  items: ReadonlyArray<NativeProLiveActivityItem | NativeProLiveOverviewItemInput>,
  locale?: string,
): string | null {
  if (!Array.isArray(items) || items.length === 0) return null;
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.summarizeLiveOverview !== 'function') return null;
  const scope = ensureLiveOverviewPluginScope(plugin);
  const cleanLocale = normalizeOptionalLocale(locale);
  const key = buildLiveOverviewFingerprint(items, cleanLocale);
  const hit = scope.cache.get(key);
  if (hit === undefined) return null;
  setBoundedMapEntry(scope.cache, key, hit, TASK_SUMMARY_CACHE_MAX);
  return hit;
}

/**
 * Summarize live active session/task overview items via the optional native Pro
 * on-device AI bridge on its own non-starvable queue/scope so card summary
 * bursts cannot drop or starve the banner, failing open on errors/timeouts.
 */
export async function summarizeLiveOverviewViaNativePro(
  items: ReadonlyArray<NativeProLiveActivityItem | NativeProLiveOverviewItemInput>,
  locale?: string,
  options?: NativeProLiveOverviewCallOptions,
): Promise<NativeProTaskSummaryResult> {
  if (!Array.isArray(items) || items.length === 0) {
    return { summary: '', summarized: false };
  }
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.summarizeLiveOverview !== 'function') {
    return { summary: '', summarized: false };
  }
  const scope = ensureLiveOverviewPluginScope(plugin);
  const cleanLocale = normalizeOptionalLocale(locale);
  const maxSummaryChars = typeof options?.maxSummaryCharacters === 'number'
    && Number.isFinite(options.maxSummaryCharacters)
    && options.maxSummaryCharacters > 0
    ? Math.floor(options.maxSummaryCharacters)
    : undefined;
  const key = buildLiveOverviewFingerprint(items, cleanLocale);
  const overviewFn = plugin.summarizeLiveOverview.bind(plugin);
  return runCachedNativeProSummary(scope, key, '', () => overviewFn({
    items: [...items],
    ...(cleanLocale ? { locale: cleanLocale } : {}),
    ...(maxSummaryChars !== undefined ? { maxSummaryCharacters: maxSummaryChars } : {}),
  }), options);
}

export async function updateNativeProLiveActivity(
  snapshot: NativeProLiveActivitySnapshot,
): Promise<void> {
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.updateLiveActivity !== 'function') return;
  try {
    const completedCount = normalizeLiveActivityCount(snapshot.completedCount);
    const focusedServerId = typeof snapshot.focusedServerId === 'string' && snapshot.focusedServerId.trim()
      ? snapshot.focusedServerId.trim().slice(0, MAX_LIVE_ACTIVITY_ID_LENGTH)
      : undefined;
    const focusedSessionName = typeof snapshot.focusedSessionName === 'string' && snapshot.focusedSessionName.trim()
      ? snapshot.focusedSessionName.trim().slice(0, MAX_LIVE_ACTIVITY_ID_LENGTH)
      : undefined;
    const normalizedSnapshot: NativeProLiveActivitySnapshot = {
      ...snapshot,
      ...(Array.isArray(snapshot.activeItems)
        ? {
            activeItems: snapshot.activeItems
              .slice(0, MAX_NATIVE_PRO_ACTIVE_ITEMS)
              .map(sanitizeLiveActivityItem),
          }
        : {}),
    };
    if (completedCount !== undefined) {
      normalizedSnapshot.completedCount = completedCount;
    } else {
      delete normalizedSnapshot.completedCount;
    }
    if (focusedServerId) {
      normalizedSnapshot.focusedServerId = focusedServerId;
    } else {
      delete normalizedSnapshot.focusedServerId;
    }
    if (focusedSessionName) {
      normalizedSnapshot.focusedSessionName = focusedSessionName;
    } else {
      delete normalizedSnapshot.focusedSessionName;
    }
    if (snapshot.suppressCompletionAlert === true) {
      normalizedSnapshot.suppressCompletionAlert = true;
    } else {
      delete normalizedSnapshot.suppressCompletionAlert;
    }
    await plugin.updateLiveActivity(normalizedSnapshot);
  } catch {
    // Optional extension bridge must fail open.
  }
}

function normalizeLiveActivityTokenPayload(
  raw: NativeProLiveActivityTokenPayload | Record<string, unknown> | null | undefined,
): NormalizedNativeProLiveActivityTokens | null {
  if (!raw || typeof raw !== 'object') return null;
  let updateToken: string | undefined;
  let pushToStartToken: string | undefined;
  let updateTokenCleared = false;
  let pushToStartTokenCleared = false;

  if ('updateToken' in raw) {
    if (typeof raw.updateToken === 'string' && raw.updateToken.trim()) {
      updateToken = raw.updateToken.trim();
    } else if (raw.updateToken === null || raw.updateToken === '') {
      updateTokenCleared = true;
    }
  }
  if ('pushToStartToken' in raw) {
    if (typeof raw.pushToStartToken === 'string' && raw.pushToStartToken.trim()) {
      pushToStartToken = raw.pushToStartToken.trim();
    } else if (raw.pushToStartToken === null || raw.pushToStartToken === '') {
      pushToStartTokenCleared = true;
    }
  }

  // Also handle Swift notifyListeners("liveActivityToken", { token, tokenKind, valid, invalidated, bundleId })
  const rawKind = typeof raw.tokenKind === 'string' ? raw.tokenKind.trim() : '';
  if (rawKind === 'update' || rawKind === 'pushToStart' || rawKind === 'push_to_start') {
    const mappedKind = rawKind === 'update' ? 'update' : 'push_to_start';
    const tok = typeof raw.token === 'string' ? raw.token.trim() : '';
    const isInvalidated = raw.invalidated === true || raw.valid === false || tok === '';
    if (isInvalidated) {
      if (mappedKind === 'update') updateTokenCleared = true;
      else pushToStartTokenCleared = true;
    } else if (mappedKind === 'update') {
      updateToken = tok;
      updateTokenCleared = false;
    } else {
      pushToStartToken = tok;
      pushToStartTokenCleared = false;
    }
  }

  const bundleId = typeof raw.bundleId === 'string' && raw.bundleId.trim() ? raw.bundleId.trim() : undefined;
  const locale = typeof raw.locale === 'string' && raw.locale.trim() ? raw.locale.trim() : undefined;
  if (!updateToken && !pushToStartToken && !updateTokenCleared && !pushToStartTokenCleared) {
    return null;
  }
  return {
    ...(updateToken ? { updateToken } : {}),
    ...(pushToStartToken ? { pushToStartToken } : {}),
    ...(updateTokenCleared ? { updateTokenCleared: true } : {}),
    ...(pushToStartTokenCleared ? { pushToStartTokenCleared: true } : {}),
    ...(bundleId ? { bundleId } : {}),
    ...(locale ? { locale } : {}),
  };
}

export async function getNativeProLiveActivityPushTokens(
  timeoutMs = LIVE_ACTIVITY_PLUGIN_READ_TIMEOUT_MS,
): Promise<NormalizedNativeProLiveActivityTokens | null> {
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.getLiveActivityPushTokens !== 'function') return null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const res = await Promise.race([
      Promise.resolve(plugin.getLiveActivityPushTokens()),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), Math.max(0, timeoutMs));
      }),
    ]);
    return normalizeLiveActivityTokenPayload(res);
  } catch {
    return null;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export function subscribeNativeProLiveActivityToken(
  handler: (tokens: NormalizedNativeProLiveActivityTokens) => void,
): () => void {
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.addListener !== 'function') {
    return () => {};
  }
  let disposed = false;
  let listenerHandle: PluginListenerHandle | null = null;
  try {
    const pending = plugin.addListener('liveActivityToken', (raw) => {
      if (disposed) return;
      const normalized = normalizeLiveActivityTokenPayload(raw);
      if (normalized) handler(normalized);
    });
    void Promise.resolve(pending).then((handle) => {
      if (!handle || typeof handle.remove !== 'function') return;
      if (disposed) {
        void Promise.resolve(handle.remove()).catch(() => {});
        return;
      }
      listenerHandle = handle;
    }).catch(() => {});
  } catch {
    // Optional listener registration failure stays isolated.
  }
  return () => {
    disposed = true;
    if (listenerHandle) {
      try {
        void Promise.resolve(listenerHandle.remove()).catch(() => {});
      } catch {
        // Ignore cleanup errors.
      }
      listenerHandle = null;
    }
  };
}

export async function triggerNativeProHapticSignature(kind: NativeProHapticKind): Promise<void> {
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.triggerHapticSignature !== 'function') return;
  try {
    await plugin.triggerHapticSignature({ kind });
  } catch {
    // Optional extension bridge must fail open.
  }
}

let liveActivityPrefSyncedPlugin: NativeProPluginContract | null = null;
let liveActivityPrefScopeEpoch = 0;
let liveActivityPrefSetterQueue: Promise<void> = Promise.resolve();
let liveActivityPrefBoolSeq = 0;
let liveActivityPrefNativeEventSeq = 0;
let liveActivityPrefLocaleReqSeq = 0;
let liveActivityPrefDesired: boolean | null = null;
let liveActivityPrefConfirmed: boolean | null = null;
let liveActivityPrefDesiredLocale: string | null = null;
let liveActivityPrefConfirmedLocale: string | null = null;
let liveActivityPrefPendingCount = 0;
let liveActivityPrefActiveWrite: { bool: boolean; locale: string | null; boolSeq: number; scopeEpoch: number } | null = null;

function ensureLiveActivityPrefPluginScope(plugin: NativeProPluginContract | null): void {
  if (plugin === liveActivityPrefSyncedPlugin) return;
  liveActivityPrefSyncedPlugin = plugin;
  liveActivityPrefScopeEpoch += 1;
  liveActivityPrefBoolSeq += 1;
  liveActivityPrefNativeEventSeq += 1;
  liveActivityPrefLocaleReqSeq += 1;
  liveActivityPrefDesired = null;
  liveActivityPrefConfirmed = null;
  liveActivityPrefDesiredLocale = null;
  liveActivityPrefConfirmedLocale = null;
  liveActivityPrefPendingCount = 0;
  liveActivityPrefActiveWrite = null;
}

export function resetNativeProLiveActivitySyncForTesting(): void {
  clearTaskSummaryState();
  liveActivityPrefSyncedPlugin = null;
  liveActivityPrefScopeEpoch += 1;
  liveActivityPrefSetterQueue = Promise.resolve();
  liveActivityPrefBoolSeq = 0;
  liveActivityPrefNativeEventSeq = 0;
  liveActivityPrefLocaleReqSeq = 0;
  liveActivityPrefDesired = null;
  liveActivityPrefConfirmed = null;
  liveActivityPrefDesiredLocale = null;
  liveActivityPrefConfirmedLocale = null;
  liveActivityPrefPendingCount = 0;
  liveActivityPrefActiveWrite = null;
}

function normalizeOptionalLocale(locale?: string | null): string | undefined {
  if (typeof locale !== 'string') return undefined;
  const trimmed = locale.trim();
  return trimmed || undefined;
}

function enqueueLiveActivityPreferenceWrite(
  plugin: NativeProPluginContract,
  scopeEpoch: number,
): Promise<void> {
  liveActivityPrefPendingCount += 1;

  const run = liveActivityPrefSetterQueue.then(async () => {
    let myBoolSeq = -1;
    let myNativeEventSeq = -1;
    let writeLocale: string | null = null;
    try {
      ensureLiveActivityPrefPluginScope(getNativeProPlugin());
      if (scopeEpoch !== liveActivityPrefScopeEpoch || plugin !== liveActivityPrefSyncedPlugin) return;

      const needBool =
        liveActivityPrefDesired !== null
        && liveActivityPrefDesired !== liveActivityPrefConfirmed;
      const needLocale =
        liveActivityPrefDesiredLocale !== null
        && liveActivityPrefDesiredLocale !== liveActivityPrefConfirmedLocale;

      if (!needBool && !needLocale) return;

      const writeBool = liveActivityPrefDesired ?? liveActivityPrefConfirmed;
      if (writeBool === null) return;

      writeLocale = needLocale ? liveActivityPrefDesiredLocale : null;
      myBoolSeq = liveActivityPrefBoolSeq;
      myNativeEventSeq = liveActivityPrefNativeEventSeq;
      liveActivityPrefActiveWrite = { bool: writeBool, locale: writeLocale, boolSeq: myBoolSeq, scopeEpoch };

      await plugin.setLiveActivityPreferences!({
        mainSessionsOnly: writeBool,
        ...(writeLocale !== null ? { locale: writeLocale } : {}),
      });

      if (scopeEpoch !== liveActivityPrefScopeEpoch) return;
      // Record what was actually persisted on native (even if desired moved back to an
      // earlier value mid-flight), so subsequent queued flushes see the true native state.
      liveActivityPrefConfirmed = writeBool;
      if (writeLocale !== null) {
        liveActivityPrefConfirmedLocale = writeLocale;
      }
    } catch {
      if (scopeEpoch === liveActivityPrefScopeEpoch && liveActivityPrefPendingCount <= 1) {
        if (
          myBoolSeq !== -1
          && liveActivityPrefBoolSeq === myBoolSeq
          && liveActivityPrefNativeEventSeq === myNativeEventSeq
        ) {
          liveActivityPrefDesired = liveActivityPrefConfirmed;
        }
        if (writeLocale !== null && liveActivityPrefDesiredLocale === writeLocale) {
          liveActivityPrefDesiredLocale = liveActivityPrefConfirmedLocale;
        }
      }
      // Optional extension bridge must fail open.
    } finally {
      if (liveActivityPrefActiveWrite?.scopeEpoch === scopeEpoch && liveActivityPrefActiveWrite?.boolSeq === myBoolSeq) {
        liveActivityPrefActiveWrite = null;
      }
      if (scopeEpoch === liveActivityPrefScopeEpoch) {
        liveActivityPrefPendingCount = Math.max(0, liveActivityPrefPendingCount - 1);
      }
    }
  });

  liveActivityPrefSetterQueue = run;
  return run;
}

export function noteNativeProLiveActivityPreferenceConfirmed(mainSessionsOnly: boolean): void {
  const plugin = getNativeProPlugin();
  ensureLiveActivityPrefPluginScope(plugin);
  const scopeEpoch = liveActivityPrefScopeEpoch;
  liveActivityPrefBoolSeq += 1;
  liveActivityPrefNativeEventSeq += 1;
  liveActivityPrefDesired = mainSessionsOnly;
  liveActivityPrefConfirmed = mainSessionsOnly;
  // Reconcile only when an incompatible boolean write is actively mid-flight;
  // when that active write resolves it updates confirmed to its written bool so
  // this queued flush restores `mainSessionsOnly` (plus any unpersisted locale).
  if (
    plugin
    && typeof plugin.setLiveActivityPreferences === 'function'
    && liveActivityPrefActiveWrite !== null
    && liveActivityPrefActiveWrite.scopeEpoch === scopeEpoch
    && liveActivityPrefActiveWrite.bool !== mainSessionsOnly
  ) {
    void enqueueLiveActivityPreferenceWrite(plugin, scopeEpoch);
  }
}

export async function getNativeProLiveActivityPreferences(): Promise<{ mainSessionsOnly: boolean } | null> {
  const plugin = getNativeProPlugin();
  ensureLiveActivityPrefPluginScope(plugin);
  if (!plugin || typeof plugin.getLiveActivityPreferences !== 'function') {
    return null;
  }
  try {
    const res = await plugin.getLiveActivityPreferences();
    if (!res || typeof res.mainSessionsOnly !== 'boolean') {
      return null;
    }
    return { mainSessionsOnly: res.mainSessionsOnly };
  } catch {
    return null;
  }
}

export async function setNativeProLiveActivityPreferences(
  mainSessionsOnly: boolean,
  options?: { locale?: string },
): Promise<void> {
  const plugin = getNativeProPlugin();
  ensureLiveActivityPrefPluginScope(plugin);
  if (!plugin || typeof plugin.setLiveActivityPreferences !== 'function') return;

  const scopeEpoch = liveActivityPrefScopeEpoch;
  const cleanLocale = normalizeOptionalLocale(options?.locale);
  if (cleanLocale !== undefined) {
    liveActivityPrefLocaleReqSeq += 1;
  }

  const boolMatches =
    liveActivityPrefDesired === mainSessionsOnly
    && (liveActivityPrefPendingCount > 0 || liveActivityPrefConfirmed === mainSessionsOnly);
  const localeMatches =
    cleanLocale === undefined
    || (liveActivityPrefDesiredLocale === cleanLocale
      && (liveActivityPrefPendingCount > 0 || liveActivityPrefConfirmedLocale === cleanLocale));

  if (boolMatches && localeMatches) {
    return liveActivityPrefSetterQueue;
  }

  if (liveActivityPrefDesired !== mainSessionsOnly) {
    liveActivityPrefBoolSeq += 1;
    liveActivityPrefDesired = mainSessionsOnly;
  }
  if (cleanLocale !== undefined) {
    liveActivityPrefDesiredLocale = cleanLocale;
  }

  return enqueueLiveActivityPreferenceWrite(plugin, scopeEpoch);
}

/**
 * Forward the active App locale to native Pro Live Activity preferences while
 * preserving the user's current `mainSessionsOnly` setting.
 */
export async function syncNativeProPreferredLocale(locale?: string): Promise<void> {
  const plugin = getNativeProPlugin();
  ensureLiveActivityPrefPluginScope(plugin);
  if (!plugin || typeof plugin.setLiveActivityPreferences !== 'function') return;

  const resolvedLocale = normalizeOptionalLocale(locale) ?? resolveAppPreferredLiveActivityLocale();
  if (!resolvedLocale) return;

  const scopeEpoch = liveActivityPrefScopeEpoch;
  const myLocaleReqSeq = ++liveActivityPrefLocaleReqSeq;

  let currentMainOnly: boolean | null =
    liveActivityPrefPendingCount > 0 && liveActivityPrefDesired !== null
      ? liveActivityPrefDesired
      : liveActivityPrefConfirmed;

  if (currentMainOnly === null) {
    const current = await getNativeProLiveActivityPreferences();
    ensureLiveActivityPrefPluginScope(getNativeProPlugin());
    if (
      scopeEpoch !== liveActivityPrefScopeEpoch
      || plugin !== liveActivityPrefSyncedPlugin
      || myLocaleReqSeq !== liveActivityPrefLocaleReqSeq
    ) {
      return;
    }
    if (liveActivityPrefPendingCount > 0 && liveActivityPrefDesired !== null) {
      currentMainOnly = liveActivityPrefDesired;
    } else if (liveActivityPrefConfirmed !== null) {
      currentMainOnly = liveActivityPrefConfirmed;
    } else if (current) {
      currentMainOnly = current.mainSessionsOnly;
    }
  }

  if (currentMainOnly === null) return;
  return setNativeProLiveActivityPreferences(currentMainOnly, { locale: resolvedLocale });
}

export function subscribeNativeProEvents(
  handler: (event: NativeProEventPayload) => void,
): () => void {
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.addListener !== 'function') {
    return () => {};
  }

  let disposed = false;
  const handles: PluginListenerHandle[] = [];
  const register = (eventName: NativeProEventName) => {
    try {
      const pending = plugin.addListener?.(eventName, (raw) => {
        if (disposed) return;
        const payload = raw && typeof raw === 'object' ? raw : undefined;
        if (eventName === 'liveActivityPreferencesChanged') {
          if (typeof payload?.mainSessionsOnly !== 'boolean') return;
          handler({ event: 'liveActivityPreferencesChanged', payload: { mainSessionsOnly: payload.mainSessionsOnly } });
          return;
        }
        handler({ event: eventName, payload } as NativeProEventPayload);
      });
      void Promise.resolve(pending).then((handle) => {
        if (!handle || typeof handle.remove !== 'function') return;
        if (disposed) {
          void Promise.resolve(handle.remove()).catch(() => {});
          return;
        }
        handles.push(handle);
      }).catch(() => {});
    } catch {
      // Optional listener registration failure stays isolated.
    }
  };

  register('proEntitlementChanged');
  register('proOpenVoice');
  register('proOpenSession');
  register('proOpenTask');
  register('liveActivityPreferencesChanged');

  return () => {
    disposed = true;
    for (const handle of handles) {
      try {
        void Promise.resolve(handle.remove()).catch(() => {});
      } catch {
        // Ignore cleanup errors.
      }
    }
  };
}

/**
 * Resolve a fallback display label emitted by iOS widgets (`proOpenSession?label=...`)
 * against known main sessions, sub-sessions, or servers without modifying state on unknown labels.
 */
export function resolveProSessionLabelTarget(
  rawLabel: string | null | undefined,
  context: {
    servers: ReadonlyArray<{ id: string; name?: string | null }>;
    mainSessions: ReadonlyArray<{ name: string; label?: string | null; project?: string | null }>;
    subSessions: ReadonlyArray<{ sessionName: string; label?: string | null }>;
  },
): { serverId: string | null; sessionName: string | null } | null {
  const target = typeof rawLabel === 'string' ? rawLabel.trim() : '';
  if (!target) return null;
  const lowerTarget = target.toLowerCase();

  for (const session of context.mainSessions) {
    if (
      session.label?.trim() === target
      || session.project?.trim() === target
      || session.name === target
    ) {
      return { serverId: null, sessionName: session.name };
    }
  }
  for (const sub of context.subSessions) {
    if (sub.label?.trim() === target || sub.sessionName === target) {
      return { serverId: null, sessionName: sub.sessionName };
    }
  }
  for (const server of context.servers) {
    if (server.id === target || server.name?.trim() === target) {
      return { serverId: server.id, sessionName: null };
    }
  }

  for (const session of context.mainSessions) {
    if (
      session.label?.trim().toLowerCase() === lowerTarget
      || session.project?.trim().toLowerCase() === lowerTarget
      || session.name.toLowerCase() === lowerTarget
    ) {
      return { serverId: null, sessionName: session.name };
    }
  }
  for (const sub of context.subSessions) {
    if (
      sub.label?.trim().toLowerCase() === lowerTarget
      || sub.sessionName.toLowerCase() === lowerTarget
    ) {
      return { serverId: null, sessionName: sub.sessionName };
    }
  }
  for (const server of context.servers) {
    if (
      server.id.toLowerCase() === lowerTarget
      || server.name?.trim().toLowerCase() === lowerTarget
    ) {
      return { serverId: server.id, sessionName: null };
    }
  }

  return null;
}

/**
 * Resolve Live Activity locale giving explicit App built-in language (`imcodes_lang`)
 * highest priority, then phone OS locale / i18n resolved locale / navigator.language.
 */
export function resolveAppPreferredLiveActivityLocale(options?: {
  i18nLocale?: string | null;
  osFallbackLocale?: string | null;
}): string | undefined {
  try {
    const explicitLang = typeof localStorage !== 'undefined'
      ? localStorage.getItem('imcodes_lang')?.trim()
      : undefined;
    if (explicitLang && isUiLocale(explicitLang)) return explicitLang;
  } catch {
    // Ignore restricted localStorage environments.
  }

  const osFallback = typeof options?.osFallbackLocale === 'string'
    ? options.osFallbackLocale.trim()
    : '';
  if (osFallback) return osFallback;

  const i18nLocale = typeof options?.i18nLocale === 'string'
    ? options.i18nLocale.trim()
    : '';
  if (i18nLocale) return i18nLocale;

  try {
    if (typeof navigator !== 'undefined' && typeof navigator.language === 'string') {
      const navLang = navigator.language.trim();
      if (navLang) return navLang;
    }
  } catch {
    // Ignore restricted navigator environments.
  }
  return undefined;
}
