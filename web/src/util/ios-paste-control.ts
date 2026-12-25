import type { Plugin, PluginListenerHandle } from '@capacitor/core';
import { base64ToFile, type RawSharedFileItem } from '../services/share-receiver.js';
import { getActiveCssZoom, getDomRectToLayoutScale } from '../ui-scale.js';

export type NativePasteSyncIntent = 'claim' | 'refresh';

export interface NativePasteSyncParams {
  ownerId: string;
  scopeEpoch: number;
  pasteSeq: number;
  visible: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  cornerRadius: number;
  backgroundColor: string;
  foregroundColor: string;
  disabled: boolean;
  /** `'claim'` transfers ownership; `'refresh'` updates active/unowned state without preempting another owner. */
  intent?: NativePasteSyncIntent;
  /** When `true`, bypasses the local `lastConfirmedKey` dedupe cache (e.g. foreground resume). */
  force?: boolean;
}

export type NativePasteSyncBridgePayload = Omit<NativePasteSyncParams, 'intent' | 'force'>;

export interface RawNativeOverlayStateEvent {
  currentOwnerId?: string | null;
  stateVersion?: number;
  reason?: 'willResignActive' | 'didEnterBackground' | 'didBecomeActive' | string;
}

export interface HideIosPasteOverlayOptions {
  /** Preserve an already-started native paste read across transient blur/resign interruption. */
  preserveInFlight?: boolean;
  /** Keep the preferred resume owner when temporarily hidden (e.g. `document.visibilityState === 'hidden'`). */
  preservePreferredOwner?: boolean;
}

export interface RawNativePasteEvent {
  ownerId?: string;
  scopeEpoch?: number;
  pasteSeq?: number;
  kind?: 'text' | 'files' | 'empty' | string;
  text?: string;
  files?: RawSharedFileItem[];
  error?: string;
}

export type ParsedNativePasteEvent =
  | { ownerId: string; scopeEpoch?: number; pasteSeq?: number; kind: 'text'; text: string }
  | { ownerId: string; scopeEpoch?: number; pasteSeq?: number; kind: 'files'; files: File[] }
  | { ownerId: string; scopeEpoch?: number; pasteSeq?: number; kind: 'empty'; error?: string };

export interface NativePasteControlPluginContract extends Plugin {
  isSupported(): Promise<{ supported?: boolean }>;
  syncOverlay(options: NativePasteSyncBridgePayload): Promise<{
    ok?: boolean;
    visible?: boolean;
    supported?: boolean;
    suspended?: boolean;
    ownerId?: string;
    currentOwnerId?: string | null;
    stateVersion?: number;
    scopeEpoch?: number;
    pasteSeq?: number;
  }>;
  hideOverlay(options?: { ownerId?: string; preserveInFlight?: boolean }): Promise<{
    ok?: boolean;
    currentOwnerId?: string | null;
    stateVersion?: number;
  }>;
  addListener(
    eventName: 'nativePaste',
    listenerFunc: (payload: RawNativePasteEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'overlayStateChanged',
    listenerFunc: (payload: RawNativeOverlayStateEvent) => void,
  ): Promise<PluginListenerHandle>;
}

export interface PasteOwnerChangeMeta {
  releasedOwnerId?: string;
  reason?: string;
}

interface PasteConsumerEntry {
  onPaste: (event: ParsedNativePasteEvent) => void;
  onOwnerChange: (confirmedOwnerId: string | null, meta?: PasteOwnerChangeMeta) => void;
  onResyncRequested?: (reason?: string) => void;
}

const NATIVE_PASTE_CONTROL_PLUGIN_NAME = 'NativePasteControl';
const DEFAULT_DARK_BG: [number, number, number] = [15, 23, 42];
const DEFAULT_LIGHT_BG: [number, number, number] = [255, 255, 255];
const DEFAULT_DARK_FG = 'rgb(203, 213, 225)';
const DEFAULT_LIGHT_FG = 'rgb(30, 41, 59)';

let cachedPluginPromise: Promise<NativePasteControlPluginContract | null> | null = null;
let cachedSupportedPromise: Promise<boolean> | null = null;
let sharedListenerHandle: PluginListenerHandle | null = null;
let sharedStateListenerHandle: PluginListenerHandle | null = null;
let sharedListenerPromise: Promise<boolean> | null = null;
let sharedListenerReady = false;
let confirmedOwnerId: string | null = null;
let pendingOwnerId: string | null = null;
let nativeMountedOwnerId: string | null = null;
let preferredResumeOwnerId: string | null = null;
let nativeLifecycleSuspended = false;
let stateListenerEpoch = 0;
let lifecycleTransitionSeq = 0;
let lastConfirmedKey: string | null = null;
let globalSyncSeq = 0;
let nativeBridgeOpSeq = 0;
let lastNativeStateVersion = 0;
let lastFallbackMountedSeq = 0;
let lastFallbackGlobalHideSeq = 0;
const lastFallbackHideSeqByOwner = new Map<string, number>();

interface NativeSettleContext {
  opSeq: number;
  kind: 'sync' | 'hide';
  ownerId?: string;
  confirmedMount?: boolean;
}

/**
 * Unify native UIKit mounted-owner settlement across both `syncOverlay` and `hideOverlay`
 * receipts: authoritative Swift `stateVersion` (when present) or monotonic fallback op/clear order
 * prevents stale failed/superseded responses from resurrecting an already-hidden/unmounted owner.
 */
function settleNativeOverlayResponse(
  res: { currentOwnerId?: string | null; stateVersion?: number } | null | undefined,
  ctx: NativeSettleContext,
): void {
  const hasVersion = typeof res?.stateVersion === 'number' && Number.isFinite(res.stateVersion);
  const hasExplicitCurrentOwner = Boolean(res && 'currentOwnerId' in res);
  const explicitOwner = typeof res?.currentOwnerId === 'string' && res.currentOwnerId.trim()
    ? res.currentOwnerId.trim()
    : null;

  if (hasVersion) {
    const ver = res!.stateVersion as number;
    if (ver < lastNativeStateVersion) return;
    lastNativeStateVersion = ver;
    if (hasExplicitCurrentOwner) {
      nativeMountedOwnerId = explicitOwner;
    } else if (ctx.kind === 'hide') {
      if (!ctx.ownerId || nativeMountedOwnerId === ctx.ownerId) {
        nativeMountedOwnerId = null;
      }
    } else if (ctx.confirmedMount && ctx.ownerId) {
      nativeMountedOwnerId = ctx.ownerId;
    } else if (ctx.ownerId && nativeMountedOwnerId === ctx.ownerId) {
      nativeMountedOwnerId = null;
    }
    return;
  }

  if (ctx.opSeq <= lastFallbackGlobalHideSeq) return;

  if (ctx.kind === 'hide') {
    if (!ctx.ownerId) {
      lastFallbackGlobalHideSeq = Math.max(lastFallbackGlobalHideSeq, ctx.opSeq);
      nativeMountedOwnerId = null;
      return;
    }
    const prevClear = lastFallbackHideSeqByOwner.get(ctx.ownerId) ?? 0;
    lastFallbackHideSeqByOwner.set(ctx.ownerId, Math.max(prevClear, ctx.opSeq));
    if (hasExplicitCurrentOwner) {
      if (ctx.opSeq >= lastFallbackMountedSeq) {
        if (explicitOwner === null || ctx.opSeq > (lastFallbackHideSeqByOwner.get(explicitOwner) ?? 0)) {
          nativeMountedOwnerId = explicitOwner;
          lastFallbackMountedSeq = ctx.opSeq;
        }
      }
    } else if (nativeMountedOwnerId === ctx.ownerId) {
      nativeMountedOwnerId = null;
    }
    return;
  }

  const ownerClearedAt = ctx.ownerId ? (lastFallbackHideSeqByOwner.get(ctx.ownerId) ?? 0) : 0;
  if (ctx.confirmedMount && ctx.ownerId) {
    if (ctx.opSeq >= lastFallbackMountedSeq && ctx.opSeq > ownerClearedAt) {
      nativeMountedOwnerId = ctx.ownerId;
      lastFallbackMountedSeq = ctx.opSeq;
    }
    return;
  }

  if (hasExplicitCurrentOwner) {
    if (explicitOwner === null) {
      if (ctx.opSeq >= lastFallbackMountedSeq && (!ctx.ownerId || nativeMountedOwnerId === ctx.ownerId)) {
        nativeMountedOwnerId = null;
        lastFallbackMountedSeq = ctx.opSeq;
      }
    } else {
      const explicitClearedAt = lastFallbackHideSeqByOwner.get(explicitOwner) ?? 0;
      if (ctx.opSeq >= lastFallbackMountedSeq && ctx.opSeq > explicitClearedAt) {
        nativeMountedOwnerId = explicitOwner;
        lastFallbackMountedSeq = ctx.opSeq;
      }
    }
  } else if (ctx.ownerId && nativeMountedOwnerId === ctx.ownerId && ctx.opSeq >= lastFallbackMountedSeq) {
    nativeMountedOwnerId = null;
  }
}

const pasteConsumers = new Map<string, PasteConsumerEntry>();

function getCapacitorGlobal(): {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
  isPluginAvailable?: (name: string) => boolean;
} | undefined {
  return (globalThis as {
    Capacitor?: {
      isNativePlatform?: () => boolean;
      getPlatform?: () => string;
      isPluginAvailable?: (name: string) => boolean;
    };
  }).Capacitor;
}

/** True only when running inside a native iOS Capacitor shell. */
export function isNativeIosRuntime(): boolean {
  const cap = getCapacitorGlobal();
  if (!cap || typeof cap.isNativePlatform !== 'function' || !cap.isNativePlatform()) {
    return false;
  }
  return typeof cap.getPlatform === 'function' && cap.getPlatform() === 'ios';
}

function hasNativePastePluginCandidate(): boolean {
  if (!isNativeIosRuntime()) return false;
  const cap = getCapacitorGlobal();
  if (typeof cap?.isPluginAvailable === 'function' && !cap.isPluginAvailable(NATIVE_PASTE_CONTROL_PLUGIN_NAME)) {
    return false;
  }
  return true;
}

async function getNativePasteControlPlugin(): Promise<NativePasteControlPluginContract | null> {
  if (!hasNativePastePluginCandidate()) return null;
  if (cachedPluginPromise) return cachedPluginPromise;
  cachedPluginPromise = (async () => {
    try {
      const { registerPlugin } = await import('@capacitor/core');
      const raw = registerPlugin<NativePasteControlPluginContract>(NATIVE_PASTE_CONTROL_PLUGIN_NAME);
      return {
        isSupported: () => raw.isSupported(),
        syncOverlay: (options: NativePasteSyncBridgePayload) => raw.syncOverlay(options),
        hideOverlay: (options?: { ownerId?: string; preserveInFlight?: boolean }) => raw.hideOverlay(options),
        addListener: (
          eventName: 'nativePaste' | 'overlayStateChanged',
          listenerFunc: ((payload: RawNativePasteEvent) => void) | ((payload: RawNativeOverlayStateEvent) => void),
        ) => (
          raw.addListener(eventName as 'nativePaste', listenerFunc as (payload: RawNativePasteEvent) => void)
        ),
      } as NativePasteControlPluginContract;
    } catch {
      cachedPluginPromise = null;
      return null;
    }
  })();
  return cachedPluginPromise;
}

function broadcastConfirmedOwner(nextOwnerId: string | null, meta?: PasteOwnerChangeMeta): void {
  for (const consumer of pasteConsumers.values()) {
    consumer.onOwnerChange(nextOwnerId, meta);
  }
}

function broadcastResyncRequested(reason?: string): void {
  for (const consumer of pasteConsumers.values()) {
    consumer.onResyncRequested?.(reason);
  }
}

function getActivePreferredResumeOwnerId(): string | null {
  if (preferredResumeOwnerId === null) return null;
  if (pasteConsumers.size === 0 || pasteConsumers.has(preferredResumeOwnerId)) {
    return preferredResumeOwnerId;
  }
  return null;
}

function handleNativeOverlayStateEvent(raw: unknown): void {
  if (!raw || typeof raw !== 'object') return;
  const candidate = raw as RawNativeOverlayStateEvent;
  const hasVersion = typeof candidate.stateVersion === 'number' && Number.isFinite(candidate.stateVersion);
  if (hasVersion && (candidate.stateVersion as number) < lastNativeStateVersion) {
    return;
  }
  const ver = hasVersion ? (candidate.stateVersion as number) : undefined;
  const reason = typeof candidate.reason === 'string' ? candidate.reason : undefined;
  const hasExplicitOwner = 'currentOwnerId' in candidate;
  const explicitOwner = typeof candidate.currentOwnerId === 'string' && candidate.currentOwnerId.trim()
    ? candidate.currentOwnerId.trim()
    : null;

  if (reason === 'didBecomeActive') {
    lifecycleTransitionSeq += 1;
    nativeLifecycleSuspended = false;
    if (ver !== undefined) {
      lastNativeStateVersion = ver;
    }
    if (hasExplicitOwner && explicitOwner !== null) {
      preferredResumeOwnerId = explicitOwner;
    }
    if (hasExplicitOwner && explicitOwner === null) {
      const hadState = confirmedOwnerId !== null
        || pendingOwnerId !== null
        || nativeMountedOwnerId !== null
        || lastConfirmedKey !== null;
      if (hadState) {
        globalSyncSeq += 1;
        confirmedOwnerId = null;
        pendingOwnerId = null;
        nativeMountedOwnerId = null;
        lastConfirmedKey = null;
        broadcastConfirmedOwner(null, { reason });
      }
    } else {
      lastConfirmedKey = null;
    }
    broadcastResyncRequested(reason);
    return;
  }

  if (hasExplicitOwner && explicitOwner === null) {
    if (reason === 'willResignActive' || reason === 'didEnterBackground') {
      lifecycleTransitionSeq += 1;
      nativeLifecycleSuspended = true;
      const priorOwner = confirmedOwnerId ?? pendingOwnerId ?? nativeMountedOwnerId;
      if (priorOwner !== null) {
        preferredResumeOwnerId = priorOwner;
      }
    }
    const opSeq = ++nativeBridgeOpSeq;
    settleNativeOverlayResponse(
      { currentOwnerId: null, stateVersion: ver },
      { opSeq, kind: 'hide' },
    );
    globalSyncSeq += 1;
    confirmedOwnerId = null;
    pendingOwnerId = null;
    lastConfirmedKey = null;
    broadcastConfirmedOwner(null, reason ? { reason } : undefined);
    return;
  }

  if (ver !== undefined && hasExplicitOwner) {
    const opSeq = ++nativeBridgeOpSeq;
    settleNativeOverlayResponse(
      { currentOwnerId: explicitOwner, stateVersion: ver },
      { opSeq, kind: 'sync', ownerId: explicitOwner ?? undefined, confirmedMount: explicitOwner !== null },
    );
  }
}

async function ensureSharedNativePasteListener(): Promise<boolean> {
  if (sharedListenerReady && sharedListenerHandle) return true;
  if (sharedListenerPromise) return sharedListenerPromise;
  sharedListenerPromise = (async () => {
    const plugin = await getNativePasteControlPlugin();
    if (!plugin) {
      sharedListenerPromise = null;
      sharedListenerReady = false;
      return false;
    }
    let stateHandle: PluginListenerHandle | null = null;
    try {
      stateHandle = await plugin.addListener('overlayStateChanged', (raw) => {
        handleNativeOverlayStateEvent(raw);
      });
    } catch {
      // Older native iOS binaries or mocks may not expose `overlayStateChanged`; keep `nativePaste` functional.
      stateHandle = null;
    }
    try {
      const handle = await plugin.addListener('nativePaste', (raw) => {
        const parsed = parseNativePasteEvent(raw);
        if (!parsed) return;
        pasteConsumers.get(parsed.ownerId)?.onPaste(parsed);
      });
      if (pasteConsumers.size === 0) {
        void Promise.resolve(handle.remove()).catch(() => {});
        if (stateHandle) void Promise.resolve(stateHandle.remove()).catch(() => {});
        sharedListenerHandle = null;
        sharedStateListenerHandle = null;
        sharedListenerPromise = null;
        sharedListenerReady = false;
        stateListenerEpoch += 1;
        lifecycleTransitionSeq += 1;
        nativeLifecycleSuspended = false;
        return false;
      }
      sharedListenerHandle = handle;
      sharedStateListenerHandle = stateHandle;
      sharedListenerReady = true;
      return true;
    } catch {
      if (stateHandle) void Promise.resolve(stateHandle.remove()).catch(() => {});
      sharedListenerHandle = null;
      sharedStateListenerHandle = null;
      sharedListenerPromise = null;
      sharedListenerReady = false;
      return false;
    }
  })();
  return sharedListenerPromise;
}

/** Reset cached plugin/coordinator state for isolated unit tests. */
export function resetIosPasteControlStateForTests(): void {
  cachedPluginPromise = null;
  cachedSupportedPromise = null;
  if (sharedListenerHandle) {
    void Promise.resolve(sharedListenerHandle.remove()).catch(() => {});
  }
  if (sharedStateListenerHandle) {
    void Promise.resolve(sharedStateListenerHandle.remove()).catch(() => {});
  }
  sharedListenerHandle = null;
  sharedStateListenerHandle = null;
  sharedListenerPromise = null;
  sharedListenerReady = false;
  confirmedOwnerId = null;
  pendingOwnerId = null;
  nativeMountedOwnerId = null;
  preferredResumeOwnerId = null;
  nativeLifecycleSuspended = false;
  stateListenerEpoch += 1;
  lifecycleTransitionSeq += 1;
  lastConfirmedKey = null;
  globalSyncSeq += 1;
  nativeBridgeOpSeq = 0;
  lastNativeStateVersion = 0;
  lastFallbackMountedSeq = 0;
  lastFallbackGlobalHideSeq = 0;
  lastFallbackHideSeqByOwner.clear();
  pasteConsumers.clear();
}

/** Checks whether native iOS UIPasteControl overlay is supported on the current runtime. */
export async function isIosNativePasteControlSupported(): Promise<boolean> {
  if (!hasNativePastePluginCandidate()) return false;
  if (cachedSupportedPromise) return cachedSupportedPromise;
  cachedSupportedPromise = (async () => {
    const plugin = await getNativePasteControlPlugin();
    if (!plugin) {
      cachedSupportedPromise = null;
      return false;
    }
    try {
      const res = await plugin.isSupported();
      return res?.supported === true;
    } catch {
      cachedSupportedPromise = null;
      return false;
    }
  })();
  return cachedSupportedPromise;
}

/** Parse and validate raw `nativePaste` event payload into a typed frontend result. */
export function parseNativePasteEvent(raw: unknown): ParsedNativePasteEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as RawNativePasteEvent;
  const ownerId = typeof candidate.ownerId === 'string' ? candidate.ownerId.trim() : '';
  if (!ownerId) return null;

  const meta: { scopeEpoch?: number; pasteSeq?: number } = {};
  if (typeof candidate.scopeEpoch === 'number' && Number.isFinite(candidate.scopeEpoch)) {
    meta.scopeEpoch = candidate.scopeEpoch;
  }
  if (typeof candidate.pasteSeq === 'number' && Number.isFinite(candidate.pasteSeq)) {
    meta.pasteSeq = candidate.pasteSeq;
  }

  if (candidate.kind === 'files') {
    const rawFiles = Array.isArray(candidate.files) ? candidate.files : [];
    const files: File[] = [];
    for (const item of rawFiles) {
      const file = base64ToFile(item);
      if (file && file.size > 0) files.push(file);
    }
    if (files.length > 0) {
      return { ownerId, ...meta, kind: 'files', files };
    }
    const err = typeof candidate.error === 'string' && candidate.error.trim()
      ? candidate.error.trim()
      : 'read_failed';
    return { ownerId, ...meta, kind: 'empty', error: err };
  }

  if (candidate.kind === 'text') {
    const text = typeof candidate.text === 'string' ? candidate.text : '';
    if (text.length > 0) {
      return { ownerId, ...meta, kind: 'text', text };
    }
    return { ownerId, ...meta, kind: 'empty' };
  }

  const error = typeof candidate.error === 'string' && candidate.error.trim()
    ? candidate.error.trim()
    : undefined;
  return error ? { ownerId, ...meta, kind: 'empty', error } : { ownerId, ...meta, kind: 'empty' };
}

type RgbaTuple = [number, number, number, number];

function parseCssRgba(raw: string | null | undefined): RgbaTuple | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === 'transparent') return [0, 0, 0, 0];
  if (trimmed.startsWith('#')) {
    const hex = trimmed.slice(1);
    if (hex.length === 3) {
      return [
        parseInt(hex[0] + hex[0], 16),
        parseInt(hex[1] + hex[1], 16),
        parseInt(hex[2] + hex[2], 16),
        1,
      ];
    }
    if (hex.length === 6) {
      return [
        parseInt(hex.slice(0, 2), 16),
        parseInt(hex.slice(2, 4), 16),
        parseInt(hex.slice(4, 6), 16),
        1,
      ];
    }
  }
  const match = trimmed.match(/^rgba?\(([^)]+)\)$/);
  if (!match) return null;
  const rawParts = match[1]
    .replace(/\//g, ',')
    .split(/[\s,]+/)
    .filter(Boolean);
  const parts = rawParts.map((rawPart, idx) => {
    if (!rawPart.endsWith('%')) return Number(rawPart);
    const pct = Number(rawPart.slice(0, -1));
    return idx < 3 ? (pct / 100) * 255 : pct / 100;
  });
  if (parts.length < 3 || parts.slice(0, 3).some((n) => Number.isNaN(n))) return null;
  const a = parts.length >= 4 && !Number.isNaN(parts[3]) ? Math.min(Math.max(parts[3], 0), 1) : 1;
  return [
    Math.round(Math.min(Math.max(parts[0], 0), 255)),
    Math.round(Math.min(Math.max(parts[1], 0), 255)),
    Math.round(Math.min(Math.max(parts[2], 0), 255)),
    a,
  ];
}

function compositeOver(fg: RgbaTuple, bg: [number, number, number]): [number, number, number] {
  const a = fg[3];
  return [
    Math.round(fg[0] * a + bg[0] * (1 - a)),
    Math.round(fg[1] * a + bg[1] * (1 - a)),
    Math.round(fg[2] * a + bg[2] * (1 - a)),
  ];
}

function isLightThemeActive(): boolean {
  if (typeof document === 'undefined') return false;
  const explicit = document.documentElement?.dataset?.theme;
  if (explicit === 'light') return true;
  if (explicit === 'dark') return false;
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-color-scheme: light)').matches;
}

/** Resolve opaque background/foreground colors and corner radius for UIPasteControl contrast compliance. */
export function resolveOpaqueButtonColors(el: HTMLElement): {
  backgroundColor: string;
  foregroundColor: string;
  cornerRadius: number;
} {
  const light = isLightThemeActive();
  const baseRgb: [number, number, number] = light ? DEFAULT_LIGHT_BG : DEFAULT_DARK_BG;
  const layers: RgbaTuple[] = [];
  let cursor: HTMLElement | null = el;
  while (cursor) {
    const cs = getComputedStyle(cursor);
    const parsed = parseCssRgba(cs.backgroundColor);
    if (parsed && parsed[3] > 0.001) {
      layers.push(parsed);
      if (parsed[3] >= 0.99) break;
    }
    cursor = cursor.parentElement;
  }
  let resolvedBg: [number, number, number] = [...baseRgb];
  for (let i = layers.length - 1; i >= 0; i -= 1) {
    resolvedBg = compositeOver(layers[i], resolvedBg);
  }

  const elStyle = getComputedStyle(el);
  const fgParsed = parseCssRgba(elStyle.color);
  let foregroundColor = light ? DEFAULT_LIGHT_FG : DEFAULT_DARK_FG;
  if (fgParsed && fgParsed[3] > 0.05) {
    const fgRgb = fgParsed[3] >= 0.99 ? [fgParsed[0], fgParsed[1], fgParsed[2]] : compositeOver(fgParsed, resolvedBg);
    foregroundColor = `rgb(${fgRgb[0]}, ${fgRgb[1]}, ${fgRgb[2]})`;
  }

  const parsedRadius = parseFloat(elStyle.borderTopLeftRadius || elStyle.borderRadius || '999');
  const cornerRadius = Number.isFinite(parsedRadius) && parsedRadius >= 0 ? parsedRadius : 999;
  return {
    backgroundColor: `rgb(${resolvedBg[0]}, ${resolvedBg[1]}, ${resolvedBg[2]})`,
    foregroundColor,
    cornerRadius,
  };
}

/** Checks that the anchor button is visible, enabled, within viewport, and unobstructed at center + inset corners. */
export function isElementTopmostForPasteOverlay(el: HTMLElement): { visible: boolean; rect?: DOMRect } {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return { visible: false };
  }
  if (document.visibilityState === 'hidden' || !el.isConnected) {
    return { visible: false };
  }
  if ((el as HTMLButtonElement).disabled) {
    return { visible: false };
  }
  const style = getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') <= 0.05) {
    return { visible: false };
  }
  const rawRect = el.getBoundingClientRect();
  if (!Number.isFinite(rawRect.left) || !Number.isFinite(rawRect.top) || rawRect.width < 4 || rawRect.height < 4) {
    return { visible: false };
  }
  const zoom = getActiveCssZoom(el.ownerDocument);
  const rectScale = getDomRectToLayoutScale(el);
  const visualScale = (Number.isFinite(zoom) && zoom > 0 && Number.isFinite(rectScale) && rectScale > 0)
    ? (zoom / rectScale)
    : 1;
  const rect = Math.abs(visualScale - 1) <= 0.0005
    ? rawRect
    : (typeof DOMRect === 'function'
        ? new DOMRect(
            rawRect.left * visualScale,
            rawRect.top * visualScale,
            rawRect.width * visualScale,
            rawRect.height * visualScale,
          )
        : ({
            left: rawRect.left * visualScale,
            top: rawRect.top * visualScale,
            width: rawRect.width * visualScale,
            height: rawRect.height * visualScale,
            right: (rawRect.left + rawRect.width) * visualScale,
            bottom: (rawRect.top + rawRect.height) * visualScale,
            x: rawRect.left * visualScale,
            y: rawRect.top * visualScale,
            toJSON() { return this; },
          } as DOMRect));
  if (!Number.isFinite(rect.left) || !Number.isFinite(rect.top) || rect.width < 4 || rect.height < 4) {
    return { visible: false };
  }
  const vw = window.innerWidth || document.documentElement?.clientWidth || 0;
  const vh = window.innerHeight || document.documentElement?.clientHeight || 0;
  if (rect.left < -1 || rect.top < -1 || rect.right > vw + 1 || rect.bottom > vh + 1) {
    return { visible: false };
  }

  if (typeof document.elementFromPoint === 'function') {
    const inset = Math.min(4, Math.max(1, Math.floor(Math.min(rect.width, rect.height) / 4)));
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const samplePoints: Array<[number, number]> = [
      [cx, cy],
      [rect.left + inset, rect.top + inset],
      [rect.right - inset, rect.top + inset],
      [rect.left + inset, rect.bottom - inset],
      [rect.right - inset, rect.bottom - inset],
    ];
    for (const [px, py] of samplePoints) {
      const hit = document.elementFromPoint(px, py);
      if (!hit || (hit !== el && !el.contains(hit))) {
        return { visible: false };
      }
    }
  }
  return { visible: true, rect };
}

/**
 * Register a composer consumer for authoritative owner-confirmation callbacks and `nativePaste` delivery.
 * Resolves `readyPromise` to `true` only once the shared native listener is attached.
 */
export function registerIosPasteConsumer(
  ownerId: string,
  callbacks: PasteConsumerEntry,
): { readyPromise: Promise<boolean>; unregister: () => void } {
  pasteConsumers.set(ownerId, callbacks);
  const readyPromise = ensureSharedNativePasteListener();
  return {
    readyPromise,
    unregister: () => {
      pasteConsumers.delete(ownerId);
      if (
        confirmedOwnerId === ownerId
        || pendingOwnerId === ownerId
        || nativeMountedOwnerId === ownerId
        || preferredResumeOwnerId === ownerId
      ) {
        void hideIosPasteOverlay(ownerId);
      }
      if (pasteConsumers.size === 0) {
        if (sharedListenerHandle) {
          const handle = sharedListenerHandle;
          sharedListenerHandle = null;
          void Promise.resolve(handle.remove()).catch(() => {});
        }
        if (sharedStateListenerHandle) {
          const stateHandle = sharedStateListenerHandle;
          sharedStateListenerHandle = null;
          void Promise.resolve(stateHandle.remove()).catch(() => {});
        }
        sharedListenerPromise = null;
        sharedListenerReady = false;
        stateListenerEpoch += 1;
        lifecycleTransitionSeq += 1;
        nativeLifecycleSuspended = false;
      }
    },
  };
}

export function isIosPasteLifecycleSuspended(): boolean {
  return nativeLifecycleSuspended;
}

export function canSyncIosPasteOverlay(ownerId: string, intent: NativePasteSyncIntent = 'claim'): boolean {
  const trimmed = ownerId.trim();
  if (!trimmed) return false;
  if (nativeLifecycleSuspended) return false;
  if (intent === 'claim') return true;
  const preferred = getActivePreferredResumeOwnerId();
  if (preferred !== null && preferred !== trimmed) {
    return false;
  }
  return (confirmedOwnerId === null || confirmedOwnerId === trimmed)
    && (pendingOwnerId === null || pendingOwnerId === trimmed)
    && (nativeMountedOwnerId === null || nativeMountedOwnerId === trimmed);
}

/**
 * Sync native UIPasteControl overlay geometry/state. Confirms ownership ONLY after
 * the native call resolves with `{ ok !== false, visible: true }` and was not superseded.
 */
export async function syncIosPasteOverlay(params: NativePasteSyncParams): Promise<boolean> {
  const ownerId = params.ownerId.trim();
  if (!ownerId) return false;
  if (!params.visible || params.disabled) {
    await hideIosPasteOverlay(ownerId);
    return false;
  }
  if (pasteConsumers.size > 0 && (!sharedListenerReady || !pasteConsumers.has(ownerId))) {
    return false;
  }

  if (nativeLifecycleSuspended) {
    return false;
  }

  const intent: NativePasteSyncIntent = params.intent ?? 'claim';
  const preferredBeforeAwait = getActivePreferredResumeOwnerId();
  if (
    intent === 'refresh'
    && ((preferredBeforeAwait !== null && preferredBeforeAwait !== ownerId)
      || (confirmedOwnerId !== null && confirmedOwnerId !== ownerId)
      || (pendingOwnerId !== null && pendingOwnerId !== ownerId)
      || (nativeMountedOwnerId !== null && nativeMountedOwnerId !== ownerId))
  ) {
    return false;
  }

  const rounded: NativePasteSyncBridgePayload = {
    ownerId,
    scopeEpoch: params.scopeEpoch,
    pasteSeq: params.pasteSeq,
    visible: params.visible,
    x: Math.round(params.x * 100) / 100,
    y: Math.round(params.y * 100) / 100,
    width: Math.round(params.width * 100) / 100,
    height: Math.round(params.height * 100) / 100,
    cornerRadius: Math.round(params.cornerRadius * 100) / 100,
    backgroundColor: params.backgroundColor,
    foregroundColor: params.foregroundColor,
    disabled: params.disabled,
  };
  const force = params.force === true;
  const key = JSON.stringify(rounded);
  if (!force && confirmedOwnerId === ownerId && pendingOwnerId === null && lastConfirmedKey === key) {
    return true;
  }

  const plugin = await getNativePasteControlPlugin();
  if (!plugin) {
    confirmedOwnerId = null;
    pendingOwnerId = null;
    nativeMountedOwnerId = null;
    lastConfirmedKey = null;
    broadcastConfirmedOwner(null);
    return false;
  }

  if (nativeLifecycleSuspended) {
    return false;
  }

  const preferredAfterAwait = getActivePreferredResumeOwnerId();
  if (
    intent === 'refresh'
    && ((preferredAfterAwait !== null && preferredAfterAwait !== ownerId)
      || (confirmedOwnerId !== null && confirmedOwnerId !== ownerId)
      || (pendingOwnerId !== null && pendingOwnerId !== ownerId)
      || (nativeMountedOwnerId !== null && nativeMountedOwnerId !== ownerId))
  ) {
    return false;
  }

  const reqSeq = ++globalSyncSeq;
  const opSeq = ++nativeBridgeOpSeq;
  const callListenerEpoch = stateListenerEpoch;
  const callLifecycleSeq = lifecycleTransitionSeq;
  pendingOwnerId = ownerId;
  if (intent === 'claim') {
    preferredResumeOwnerId = ownerId;
  }
  // Clear prior confirmation immediately when transferring ownership away from a previous owner,
  // while preserving `nativeMountedOwnerId` until the new owner actually succeeds in native UIKit.
  if (confirmedOwnerId !== null && confirmedOwnerId !== ownerId) {
    confirmedOwnerId = null;
    lastConfirmedKey = null;
    broadcastConfirmedOwner(null);
  }

  try {
    const res = await plugin.syncOverlay(rounded);
    const hasVer = typeof res?.stateVersion === 'number' && Number.isFinite(res.stateVersion);
    const isFreshReceipt = !hasVer || (res!.stateVersion as number) >= lastNativeStateVersion;
    const confirmed = Boolean(res && res.ok !== false && res.visible === true);
    if (
      res?.suspended === true
      && isFreshReceipt
      && callListenerEpoch === stateListenerEpoch
      && callLifecycleSeq === lifecycleTransitionSeq
    ) {
      nativeLifecycleSuspended = true;
    }
    settleNativeOverlayResponse(res, {
      opSeq,
      kind: 'sync',
      ownerId,
      confirmedMount: confirmed,
    });

    if (confirmed && pasteConsumers.size > 0 && !pasteConsumers.has(ownerId)) {
      const cleanupOpSeq = ++nativeBridgeOpSeq;
      void plugin.hideOverlay({ ownerId }).then((hideRes) => {
        settleNativeOverlayResponse(hideRes, {
          opSeq: cleanupOpSeq,
          kind: 'hide',
          ownerId,
        });
      }).catch(() => {});
    }

    if (reqSeq !== globalSyncSeq) {
      return false;
    }
    pendingOwnerId = null;
    if (!confirmed || (pasteConsumers.size > 0 && !pasteConsumers.has(ownerId))) {
      confirmedOwnerId = null;
      lastConfirmedKey = null;
      if (res?.suspended !== true && preferredResumeOwnerId === ownerId) {
        preferredResumeOwnerId = null;
      }
      broadcastConfirmedOwner(null);
      return false;
    }
    confirmedOwnerId = ownerId;
    preferredResumeOwnerId = ownerId;
    lastConfirmedKey = key;
    broadcastConfirmedOwner(ownerId);
    return true;
  } catch {
    if (reqSeq === globalSyncSeq) {
      pendingOwnerId = null;
      confirmedOwnerId = null;
      lastConfirmedKey = null;
      broadcastConfirmedOwner(null);
    }
    return false;
  }
}

/**
 * Hide the native UIPasteControl overlay. When `ownerId` is provided, hiding only applies
 * if that composer currently owns, has an in-flight sync for, or still holds the mounted native overlay.
 */
export async function hideIosPasteOverlay(
  ownerId?: string,
  options?: HideIosPasteOverlayOptions,
): Promise<void> {
  const preserveInFlight = options?.preserveInFlight === true;
  const keepPreferredOwner = preserveInFlight || options?.preservePreferredOwner === true;
  let releasedOwnerId: string | undefined;
  const opSeq = ++nativeBridgeOpSeq;
  if (ownerId !== undefined) {
    const ownsConfirmed = confirmedOwnerId === ownerId;
    const ownsPending = pendingOwnerId === ownerId;
    const ownsMounted = nativeMountedOwnerId === ownerId;
    const ownsPreferred = !keepPreferredOwner && preferredResumeOwnerId === ownerId;
    if (!ownsConfirmed && !ownsPending && !ownsMounted && !ownsPreferred) {
      return;
    }
    releasedOwnerId = ownerId;
    if (ownsPending || (pendingOwnerId === null && (ownsConfirmed || ownsMounted))) {
      globalSyncSeq += 1;
    }
    const prevClear = lastFallbackHideSeqByOwner.get(ownerId) ?? 0;
    lastFallbackHideSeqByOwner.set(ownerId, Math.max(prevClear, opSeq));
    if (ownsPending) pendingOwnerId = null;
    if (ownsMounted) nativeMountedOwnerId = null;
    if (ownsPreferred) preferredResumeOwnerId = null;
    const meta = keepPreferredOwner ? undefined : { releasedOwnerId };
    if (ownsConfirmed) {
      confirmedOwnerId = null;
      lastConfirmedKey = null;
      broadcastConfirmedOwner(null, meta);
    } else if ((ownsMounted || ownsPreferred) && confirmedOwnerId === null && pendingOwnerId === null) {
      broadcastConfirmedOwner(null, meta);
    }
  } else {
    if (
      confirmedOwnerId === null
      && pendingOwnerId === null
      && nativeMountedOwnerId === null
      && (keepPreferredOwner || preferredResumeOwnerId === null)
      && lastConfirmedKey === null
    ) {
      return;
    }
    releasedOwnerId = confirmedOwnerId ?? nativeMountedOwnerId ?? pendingOwnerId ?? preferredResumeOwnerId ?? undefined;
    globalSyncSeq += 1;
    lastFallbackGlobalHideSeq = Math.max(lastFallbackGlobalHideSeq, opSeq);
    confirmedOwnerId = null;
    pendingOwnerId = null;
    nativeMountedOwnerId = null;
    if (!keepPreferredOwner) preferredResumeOwnerId = null;
    lastConfirmedKey = null;
    broadcastConfirmedOwner(null, !keepPreferredOwner && releasedOwnerId ? { releasedOwnerId } : undefined);
  }

  const plugin = await getNativePasteControlPlugin();
  if (!plugin) return;
  try {
    const bridgeOptions: { ownerId?: string; preserveInFlight?: boolean } = {};
    if (ownerId !== undefined) bridgeOptions.ownerId = ownerId;
    if (preserveInFlight) bridgeOptions.preserveInFlight = true;
    const hideRes = await plugin.hideOverlay(bridgeOptions);
    settleNativeOverlayResponse(hideRes, {
      opSeq,
      kind: 'hide',
      ownerId,
    });
  } catch {
    // Ignore transient native bridge errors
  }
}

/** Subscribe to `nativePaste` events for a single ownerId (convenience helper for tests/callers). */
export function subscribeIosNativePaste(
  handler: (event: ParsedNativePasteEvent) => void,
  ownerId = '__default__',
  onOwnerChange: (confirmedOwnerId: string | null, meta?: PasteOwnerChangeMeta) => void = () => {},
): () => void {
  const { unregister } = registerIosPasteConsumer(ownerId, {
    onPaste: handler,
    onOwnerChange,
  });
  return unregister;
}
