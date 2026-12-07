import type { PluginListenerHandle } from '@capacitor/core';
import {
  buildLiveActivityActiveItems,
  MAX_LIVE_ACTIVITY_ACTIVE_ITEMS,
  sanitizeLiveActivityItem,
  type LiveActivityActiveBrainLike,
  type LiveActivityActiveMainSessionLike,
  type LiveActivityActiveSubSessionLike,
  type LiveActivityActiveTaskLike,
  type LiveActivityContentState,
  type LiveActivityItem,
  type LiveActivityPendingQuestionLike,
  type LiveActivityStage,
} from '@shared/live-activity.js';
import { isNative, isValidServerUrl } from './native.js';

export const IMCODES_PRO_PLUGIN_NAME = 'ImcodesPro';
export const MAX_NATIVE_PRO_ACTIVE_ITEMS = MAX_LIVE_ACTIVITY_ACTIVE_ITEMS;
const POLISH_TIMEOUT_MS = 1500;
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
  | { event: 'proEntitlementChanged'; payload?: { active?: boolean } }
  | { event: 'proOpenVoice'; payload?: { serverId?: string; sessionName?: string } }
  | { event: 'proOpenSession'; payload?: { serverId?: string; sessionName?: string; label?: string } }
  | { event: 'proOpenTask'; payload?: { taskId?: string; serverId?: string; sessionName?: string } }
  | { event: 'liveActivityToken'; payload?: NativeProLiveActivityTokenPayload }
  | { event: 'liveActivityPreferencesChanged'; payload?: { mainSessionsOnly?: boolean } };

export const buildNativeProActiveItems = buildLiveActivityActiveItems;

export type NativeProHapticKind = 'success' | 'warning' | 'step';

export interface NativeProPolishContext {
  language?: string;
  project?: string;
  hotwords?: string[];
}

export interface NativeProPluginContract {
  canAddCustomServer?: (args: { count: number }) => Promise<{ allowed?: boolean; reason?: string }>;
  openPaywall?: (args: { reason?: string }) => Promise<{ unlocked?: boolean }>;
  openSettings?: () => Promise<{ opened?: boolean }>;
  syncCustomServers?: (args: { urls: string[] }) => Promise<void>;
  getSyncedCustomServers?: () => Promise<{ urls?: unknown[] }>;
  polishTranscript?: (args: {
    text: string;
    language?: string;
    project?: string;
    hotwords?: string[];
  }) => Promise<{ text?: string; polished?: boolean }>;
  updateLiveActivity?: (args: NativeProLiveActivitySnapshot) => Promise<void>;
  getLiveActivityPreferences?: () => Promise<{ mainSessionsOnly?: boolean }>;
  setLiveActivityPreferences?: (args: { mainSessionsOnly: boolean }) => Promise<void>;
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

export async function openNativeProPaywall(reason: string): Promise<{ unlocked?: boolean }> {
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.openPaywall !== 'function') {
    return {};
  }
  try {
    const res = await plugin.openPaywall({ reason });
    return typeof res?.unlocked === 'boolean' ? { unlocked: res.unlocked } : {};
  } catch {
    return {};
  }
}

export async function openNativeProSettings(): Promise<boolean> {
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

export async function updateNativeProLiveActivity(
  snapshot: NativeProLiveActivitySnapshot,
): Promise<void> {
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.updateLiveActivity !== 'function') return;
  try {
    const normalizedSnapshot: NativeProLiveActivitySnapshot = Array.isArray(snapshot.activeItems)
      ? {
          ...snapshot,
          activeItems: snapshot.activeItems
            .slice(0, MAX_NATIVE_PRO_ACTIVE_ITEMS)
            .map(sanitizeLiveActivityItem),
        }
      : snapshot;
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

export async function getNativeProLiveActivityPreferences(): Promise<{ mainSessionsOnly: boolean }> {
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.getLiveActivityPreferences !== 'function') {
    return { mainSessionsOnly: true };
  }
  try {
    const res = await plugin.getLiveActivityPreferences();
    return { mainSessionsOnly: res?.mainSessionsOnly !== false };
  } catch {
    return { mainSessionsOnly: true };
  }
}

export async function setNativeProLiveActivityPreferences(mainSessionsOnly: boolean): Promise<void> {
  const plugin = getNativeProPlugin();
  if (!plugin || typeof plugin.setLiveActivityPreferences !== 'function') return;
  try {
    await plugin.setLiveActivityPreferences({ mainSessionsOnly });
  } catch {
    // Optional extension bridge must fail open.
  }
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
