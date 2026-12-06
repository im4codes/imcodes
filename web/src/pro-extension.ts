import type { PluginListenerHandle } from '@capacitor/core';
import { getAgentBadgeConfig } from './agent-display.js';
import { isNative, isValidServerUrl } from './native.js';

export const IMCODES_PRO_PLUGIN_NAME = 'ImcodesPro';
export const MAX_NATIVE_PRO_ACTIVE_ITEMS = 4;
const MAX_NATIVE_PRO_ITEM_LABEL_LENGTH = 48;
const POLISH_TIMEOUT_MS = 1500;

export type NativeProEventName = 'proEntitlementChanged' | 'proOpenVoice' | 'proOpenSession';

export type NativeProEventPayload =
  | { event: 'proEntitlementChanged'; payload?: { active?: boolean } }
  | { event: 'proOpenVoice'; payload?: { serverId?: string; sessionName?: string } }
  | { event: 'proOpenSession'; payload?: { serverId?: string; sessionName?: string } };

export interface NativeProLiveActivityItem {
  label: string;
  badge?: string;
  colorHex?: string;
  state: 'running' | 'waiting';
}

export interface NativeProLiveActivitySnapshot {
  runningCount: number;
  totalCount?: number;
  waitingCount: number;
  activeLabel?: string;
  urgentPrompt?: string;
  locale?: string;
  activeItems?: NativeProLiveActivityItem[];
  updatedAt: number;
}

export interface NativeProActiveMainSessionLike {
  name: string;
  label?: string | null;
  project?: string | null;
  agentType?: string | null;
}

export interface NativeProActiveSubSessionLike {
  sessionName: string;
  label?: string | null;
  type?: string | null;
}

export interface NativeProPendingQuestionLike {
  sessionName: string;
  questions?: ReadonlyArray<{ header?: string | null }>;
}

function cleanActiveItemLabel(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.slice(0, MAX_NATIVE_PRO_ITEM_LABEL_LENGTH);
}

function toNativeProActiveItem(
  rawLabel: string,
  agentType: string | null | undefined,
  state: 'running' | 'waiting',
): NativeProLiveActivityItem {
  const badgeCfg = getAgentBadgeConfig(agentType);
  return {
    label: cleanActiveItemLabel(rawLabel),
    ...(badgeCfg ? { badge: badgeCfg.label, colorHex: badgeCfg.color } : {}),
    state,
  };
}

/**
 * Derive up to 4 live active items prioritizing pending-question waiting sessions,
 * then running main sessions, then running sub-sessions.
 */
export function buildNativeProActiveItems(params: {
  visibleMainSessions: ReadonlyArray<NativeProActiveMainSessionLike>;
  subSessions: ReadonlyArray<NativeProActiveSubSessionLike>;
  runningMain: ReadonlyArray<NativeProActiveMainSessionLike>;
  runningSubs: ReadonlyArray<NativeProActiveSubSessionLike>;
  pendingQuestions: ReadonlyArray<NativeProPendingQuestionLike>;
}): NativeProLiveActivityItem[] {
  const mainByName = new Map<string, NativeProActiveMainSessionLike>();
  for (const session of params.visibleMainSessions) {
    mainByName.set(session.name, session);
  }
  const subByName = new Map<string, NativeProActiveSubSessionLike>();
  for (const sub of params.subSessions) {
    subByName.set(sub.sessionName, sub);
  }

  const items: NativeProLiveActivityItem[] = [];
  const seen = new Set<string>();

  for (const q of params.pendingQuestions) {
    if (items.length >= MAX_NATIVE_PRO_ACTIVE_ITEMS) break;
    if (!q.sessionName || seen.has(q.sessionName)) continue;
    seen.add(q.sessionName);
    const main = mainByName.get(q.sessionName);
    if (main) {
      const label = main.label?.trim() || main.project?.trim() || main.name;
      items.push(toNativeProActiveItem(label, main.agentType, 'waiting'));
      continue;
    }
    const sub = subByName.get(q.sessionName);
    if (sub) {
      const label = sub.label?.trim() || sub.sessionName;
      items.push(toNativeProActiveItem(label, sub.type, 'waiting'));
      continue;
    }
    const fallbackLabel = q.questions?.[0]?.header?.trim() || q.sessionName;
    items.push(toNativeProActiveItem(fallbackLabel, undefined, 'waiting'));
  }

  for (const session of params.runningMain) {
    if (items.length >= MAX_NATIVE_PRO_ACTIVE_ITEMS) break;
    if (!session.name || seen.has(session.name)) continue;
    seen.add(session.name);
    const label = session.label?.trim() || session.project?.trim() || session.name;
    items.push(toNativeProActiveItem(label, session.agentType, 'running'));
  }

  for (const sub of params.runningSubs) {
    if (items.length >= MAX_NATIVE_PRO_ACTIVE_ITEMS) break;
    if (!sub.sessionName || seen.has(sub.sessionName)) continue;
    seen.add(sub.sessionName);
    const label = sub.label?.trim() || sub.sessionName;
    items.push(toNativeProActiveItem(label, sub.type, 'running'));
  }

  return items;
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
            .map((item) => ({
              label: cleanActiveItemLabel(item.label ?? ''),
              ...(typeof item.badge === 'string' && item.badge.trim() ? { badge: item.badge.trim() } : {}),
              ...(typeof item.colorHex === 'string' && item.colorHex.trim() ? { colorHex: item.colorHex.trim() } : {}),
              state: item.state === 'waiting' ? 'waiting' : 'running',
            })),
        }
      : snapshot;
    await plugin.updateLiveActivity(normalizedSnapshot);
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
