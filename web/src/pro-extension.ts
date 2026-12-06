import type { PluginListenerHandle } from '@capacitor/core';
import { isValidServerUrl } from './native.js';

export const IMCODES_PRO_PLUGIN_NAME = 'ImcodesPro';
const POLISH_TIMEOUT_MS = 1500;

export type NativeProEventName = 'proEntitlementChanged' | 'proOpenVoice' | 'proOpenSession';

export type NativeProEventPayload =
  | { event: 'proEntitlementChanged'; payload?: { active?: boolean } }
  | { event: 'proOpenVoice'; payload?: { sessionName?: string } }
  | { event: 'proOpenSession'; payload?: { serverId?: string; sessionName?: string } };

export interface NativeProLiveActivitySnapshot {
  runningCount: number;
  waitingCount: number;
  activeLabel?: string;
  urgentPrompt?: string;
  updatedAt: number;
}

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
    const cap = (globalThis as { Capacitor?: CapacitorGlobalLike }).Capacitor;
    if (!cap || typeof cap !== 'object') return null;
    if (typeof cap.isNativePlatform === 'function' && !cap.isNativePlatform()) {
      return null;
    }
    const plugin = cap.Plugins?.[IMCODES_PRO_PLUGIN_NAME];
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
    await plugin.updateLiveActivity(snapshot);
  } catch {
    // Optional extension bridge must fail open.
  }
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
