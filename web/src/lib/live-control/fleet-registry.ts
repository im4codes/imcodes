/**
 * Fine-grained external store for Live Control.
 *
 * Keeps all high-frequency state (target highlights, connection status, view
 * mode, transcripts, tool logs, and fleet confirmations) completely outside
 * `App()` so WKWebView / Preact never triggers root-tree rerenders.
 *
 * Invariants:
 * - Target keys reuse `remoteDesktopHostKey()` so primary and companion
 *   accounts never collide or lose `accountUserId`.
 * - Ephemeral API keys are bound to `{ accountScope, profileId, provider, endpointUrl }`
 *   and invalidated whenever any binding field changes or account resets.
 * - Target descriptor snapshot reference changes only when the real list
 *   content changes (handles same-count swaps, renames, and slot reorders).
 * - Action logs and confirmation records store structured keys + params so
 *   UI renders every string via i18n.
 */
import type {
  LiveChatMediaMode,
  LiveControlFleetOsFilter,
  LiveControlProviderConfig,
  LiveControlProviderType,
  LiveControlSessionMetrics,
  LiveControlTargetDescriptor,
  LiveControlTargetHighlight,
  LiveControlViewMode,
} from '@shared/live-control.js';
import type { BrainTargetScope } from './brain-bridge.js';
import { listControllableMachines, type MachineListItem } from '../../api/machines.js';
import { getPcAppBridge, type PcAppLocalNodeStatus } from '../../native-platform.js';
import {
  remoteDesktopHostKey,
  type RemoteDesktopManagedConnection,
} from '../../remote-desktop-connection-manager.js';

export type LiveControlConnectionState =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'error';

export type LiveControlTargetKind = 'local' | 'wall' | 'panel' | 'discovered';
export type LiveControlEntryContext = 'single_remote' | 'wall' | 'local' | 'chat';

export interface BoundChatSessionInfo {
  sessionName: string;
  label: string;
  project?: string;
  serverId: string;
  externalRelayOrigin?: string | null;
  accountUserId?: string | null;
  shareTargetKey?: string | null;
}

export interface RegisteredLiveTarget {
  hostKey: string;
  serverId: string;
  nodeId?: string;
  accountUserId?: string | null;
  displayName: string;
  os?: LiveControlFleetOsFilter | string | null;
  online: boolean;
  canView: boolean;
  canExecute: boolean;
  kind: LiveControlTargetKind;
  slot?: number;
  controlMode?: 'rcu' | 'webrtc' | 'hybrid';
  width?: number;
  height?: number;
  getVideoElement?: () => HTMLVideoElement | null;
  getConnection?: () => RemoteDesktopManagedConnection | null;
}

export interface FrozenFleetTarget {
  hostKey: string;
  serverId: string;
  nodeId?: string;
  accountUserId?: string | null;
  displayName: string;
  os?: LiveControlFleetOsFilter | string | null;
  width?: number;
  height?: number;
}

export interface LiveControlTranscriptEntry {
  id: string;
  role: 'user' | 'assistant' | 'system';
  text: string;
  final: boolean;
  timestamp: number;
}

export interface LiveControlActionLogEntry {
  id: string;
  tool: string;
  targetId?: string;
  summaryKey: string;
  summaryParams?: Record<string, string | number>;
  ok: boolean;
  durationMs?: number;
  timestamp: number;
}

export interface PendingFleetConfirmation {
  token: string;
  actionSummaryKey: string;
  actionSummaryParams: Record<string, string | number>;
  frozenTargets: FrozenFleetTarget[];
  toolArgs: Record<string, unknown>;
  createdAt: number;
}

export interface LiveControlUiState {
  open: boolean;
  settingsOpen: boolean;
  connectionState: LiveControlConnectionState;
  connectionDetail: string | null;
  entryContext: LiveControlEntryContext;
  configLoaded: boolean;
  viewMode: LiveControlViewMode;
  focusedTargetId: string | null;
  muted: boolean;
  headphoneFullDuplex: boolean;
  assistantSpeaking: boolean;
  localScreenActive: boolean;
  localScreenDenied: boolean;
  fps: number;
  carouselIntervalMs: number;
  confirmFleetBroadcast: boolean;
  manualLocalNodeId: string | null;
  localNodeStatus: PcAppLocalNodeStatus | null;
  localNodeInstalling: boolean;
  localNodeError: string | null;
  pendingFleetConfirmation: PendingFleetConfirmation | null;
  activeProfileId: string | null;
  profiles: LiveControlProviderConfig[];
  transcript: LiveControlTranscriptEntry[];
  actionLog: LiveControlActionLogEntry[];
  boundChatSession: BoundChatSessionInfo | null;
  chatMediaMode: LiveChatMediaMode;
  chatCameraFacing: 'user' | 'environment';
  chatMediaNotice: string | null;
  chatPreviewStream: MediaStream | null;
  chatPreviewSnapshotUrl: string | null;
  chatCanShareScreen: boolean;
  chatCanUseCamera: boolean;
  chatBoundSessionBusy: boolean;
  currentChatSessionName: string | null;
  currentChatSessionLabel: string | null;
  currentChatServerId: string | null;
  currentChatExternalRelayOrigin: string | null;
  currentChatAccountUserId: string | null;
  currentChatShareTargetKey: string | null;
  currentChatScope: BrainTargetScope | null;
  currentChatCanWriteVoiceSummary: boolean;
  activeCallId: string | null;
  activeRouteKind: 'direct' | 'relay' | 'unknown' | null;
  busyTakeoverPending: boolean;
  busyHostName: string | null;
  lastMetrics: LiveControlSessionMetrics | null;
  lastError: string | null;
  lastFallbackReason: string | null;
  targetsVersion: number;
  targetCount: number;
  wallTargetCount: number;
  hasLocalTarget: boolean;
}

export interface LiveTargetHighlightState {
  highlight: LiveControlTargetHighlight;
  slot: number | null;
  focused: boolean;
}

export interface LiveMicLevelSnapshot {
  level: number;
  capturing: boolean;
}

const DEFAULT_MIC_LEVEL: LiveMicLevelSnapshot = Object.freeze({
  level: 0,
  capturing: false,
});

interface ScopedEphemeralKey {
  apiKey: string;
  provider: LiveControlProviderType;
  endpointUrl: string;
  accountScope: string;
}

const DEFAULT_HIGHLIGHT: LiveTargetHighlightState = Object.freeze({
  highlight: 'idle',
  slot: null,
  focused: false,
});

const MAX_TRANSCRIPT_ENTRIES = 60;
const MAX_ACTION_LOG_ENTRIES = 80;
const DEFAULT_FPS = 1;
const DEFAULT_CAROUSEL_INTERVAL_MS = 3_000;
const LOCAL_NODE_PREF_KEY = 'imcodes.liveControl.manualLocalNodeId';
const CONFIRM_BROADCAST_PREF_KEY = 'imcodes.liveControl.confirmFleetBroadcast';
const CAROUSEL_INTERVAL_PREF_KEY = 'imcodes.liveControl.carouselIntervalMs';
const HEADPHONE_FULL_DUPLEX_PREF_KEY = 'imcodes.liveControl.headphoneFullDuplex';

type Listener = () => void;
type ResetHandler = () => void;
type TopologyChangeHandler = (targets: LiveControlTargetDescriptor[]) => void;
type LocalTargetChangeHandler = (local: RegisteredLiveTarget | null) => void;

function readStorage(key: string): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Private WebViews may disallow localStorage.
  }
}

function normalizeOs(os: string | null | undefined): LiveControlFleetOsFilter | string | null {
  if (!os) return null;
  const lower = os.trim().toLowerCase();
  if (lower.startsWith('win')) return 'win';
  if (lower.startsWith('mac') || lower.includes('darwin')) return 'mac';
  if (lower.includes('linux') || lower.includes('ubuntu') || lower.includes('debian')) return 'linux';
  return os;
}

function readInitialConfirmBroadcast(): boolean {
  const stored = readStorage(CONFIRM_BROADCAST_PREF_KEY);
  return stored === null ? true : stored !== 'false';
}

function readInitialHeadphoneFullDuplex(): boolean {
  return readStorage(HEADPHONE_FULL_DUPLEX_PREF_KEY) === 'true';
}

function readInitialCarouselInterval(): number {
  const stored = Number(readStorage(CAROUSEL_INTERVAL_PREF_KEY));
  if (Number.isFinite(stored) && stored >= 1_000 && stored <= 30_000) return Math.round(stored);
  return DEFAULT_CAROUSEL_INTERVAL_MS;
}

function descriptorFingerprint(list: readonly LiveControlTargetDescriptor[]): string {
  return list
    .map((d) => `${d.id}\0${d.selector}\0${d.name}\0${d.serverId ?? ''}\0${d.nodeId ?? ''}\0${d.os ?? ''}\0${d.online ? 1 : 0}\0${d.canExecute ? 1 : 0}`)
    .join('\n');
}

function createInitialUiState(): LiveControlUiState {
  return {
    open: false,
    settingsOpen: false,
    connectionState: 'idle',
    connectionDetail: null,
    entryContext: 'single_remote',
    configLoaded: false,
    viewMode: 'single',
    focusedTargetId: null,
    muted: false,
    headphoneFullDuplex: readInitialHeadphoneFullDuplex(),
    assistantSpeaking: false,
    localScreenActive: false,
    localScreenDenied: false,
    fps: DEFAULT_FPS,
    carouselIntervalMs: readInitialCarouselInterval(),
    confirmFleetBroadcast: readInitialConfirmBroadcast(),
    manualLocalNodeId: readStorage(LOCAL_NODE_PREF_KEY),
    localNodeStatus: null,
    localNodeInstalling: false,
    localNodeError: null,
    pendingFleetConfirmation: null,
    activeProfileId: null,
    profiles: [],
    transcript: [],
    actionLog: [],
    boundChatSession: null,
    chatMediaMode: 'audio',
    chatCameraFacing: 'user',
    chatMediaNotice: null,
    chatPreviewStream: null,
    chatPreviewSnapshotUrl: null,
    chatCanShareScreen: false,
    chatCanUseCamera: false,
    chatBoundSessionBusy: false,
    currentChatSessionName: null,
    currentChatSessionLabel: null,
    currentChatServerId: null,
    currentChatExternalRelayOrigin: null,
    currentChatAccountUserId: null,
    currentChatShareTargetKey: null,
    currentChatScope: null,
    currentChatCanWriteVoiceSummary: false,
    activeCallId: null,
    activeRouteKind: null,
    busyTakeoverPending: false,
    busyHostName: null,
    lastMetrics: null,
    lastError: null,
    lastFallbackReason: null,
    targetsVersion: 0,
    targetCount: 0,
    wallTargetCount: 0,
    hasLocalTarget: false,
  };
}

class LiveControlFleetRegistry {
  private readonly wallTargets = new Map<string, RegisteredLiveTarget>();
  private readonly panelTargets = new Map<string, RegisteredLiveTarget>();
  private readonly discoveredTargets = new Map<string, RegisteredLiveTarget>();
  private readonly highlights = new Map<string, LiveControlTargetHighlight>();
  private readonly uiListeners = new Set<Listener>();
  private readonly targetListeners = new Set<Listener>();
  private readonly micLevelListeners = new Set<Listener>();
  private readonly highlightListeners = new Map<string, Set<Listener>>();
  private readonly highlightSnapshots = new Map<string, LiveTargetHighlightState>();
  private readonly resetHandlers = new Set<ResetHandler>();
  private readonly topologyListeners = new Set<TopologyChangeHandler>();
  private readonly localTargetListeners = new Set<LocalTargetChangeHandler>();
  private readonly ephemeralApiKeys = new Map<string, ScopedEphemeralKey>();
  private uiState: LiveControlUiState = createInitialUiState();
  private micLevel: LiveMicLevelSnapshot = DEFAULT_MIC_LEVEL;
  private targetsSnapshot: LiveControlTargetDescriptor[] = [];
  private lastTargetsFingerprint = '';
  private lastLocalIdentity = '';
  private localNodeBridgeUnsub: (() => void) | null = null;
  private localNodeInitPromise: Promise<PcAppLocalNodeStatus | null> | null = null;
  private accountEpoch = 0;
  private accountScope = 'default';
  private seq = 0;

  private nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}_${Date.now()}_${this.seq}`;
  }

  getAccountEpoch(): number {
    return this.accountEpoch;
  }

  getAccountScope(): string {
    return this.accountScope;
  }

  setAccountScope(scope: string | null | undefined): void {
    const normalized = scope?.trim() || 'default';
    if (normalized === this.accountScope) return;
    this.accountScope = normalized;
    this.ephemeralApiKeys.clear();
  }

  getState(): LiveControlUiState {
    return this.uiState;
  }

  getTargetsSnapshot(): LiveControlTargetDescriptor[] {
    return this.targetsSnapshot;
  }

  subscribeState = (listener: Listener): (() => void) => {
    this.uiListeners.add(listener);
    return () => {
      this.uiListeners.delete(listener);
    };
  };

  subscribeTargets = (listener: Listener): (() => void) => {
    this.targetListeners.add(listener);
    return () => {
      this.targetListeners.delete(listener);
    };
  };

  getMicLevelSnapshot = (): LiveMicLevelSnapshot => this.micLevel;

  subscribeMicLevel = (listener: Listener): (() => void) => {
    this.micLevelListeners.add(listener);
    return () => {
      this.micLevelListeners.delete(listener);
    };
  };

  /**
   * Updates the isolated mic-level leaf store without mutating `LiveControlUiState`
   * so high-frequency level meters never trigger dock-wide or root rerenders.
   */
  setMicLevel(level: number, capturing: boolean): void {
    const nextLevel = capturing && Number.isFinite(level)
      ? Math.min(1, Math.max(0, level))
      : 0;
    const prev = this.micLevel;
    const clearingToZero = nextLevel === 0 && prev.level !== 0;
    if (prev.capturing === capturing && !clearingToZero && Math.abs(prev.level - nextLevel) < 0.005) {
      return;
    }
    this.micLevel = nextLevel === 0 && !capturing
      ? DEFAULT_MIC_LEVEL
      : { level: nextLevel, capturing };
    for (const listener of this.micLevelListeners) listener();
  }

  onTopologyChange(listener: TopologyChangeHandler): () => void {
    this.topologyListeners.add(listener);
    return () => {
      this.topologyListeners.delete(listener);
    };
  }

  onLocalTargetChange(listener: LocalTargetChangeHandler): () => void {
    this.localTargetListeners.add(listener);
    return () => {
      this.localTargetListeners.delete(listener);
    };
  }

  registerResetHandler(handler: ResetHandler): () => void {
    this.resetHandlers.add(handler);
    return () => {
      this.resetHandlers.delete(handler);
    };
  }

  private emitUi(): void {
    for (const listener of this.uiListeners) listener();
  }

  private emitTargets(): void {
    const wallTargetCount = this.wallTargets.size;
    const descriptors = this.listTargets();
    const fp = descriptorFingerprint(descriptors);
    const listChanged = fp !== this.lastTargetsFingerprint;
    if (listChanged) {
      this.lastTargetsFingerprint = fp;
      this.targetsSnapshot = descriptors;
    }
    const hasLocalTarget = Boolean(this.getLocalTarget());
    const nextVersion = listChanged ? this.uiState.targetsVersion + 1 : this.uiState.targetsVersion;
    if (
      listChanged
      || this.uiState.targetCount !== descriptors.length
      || this.uiState.wallTargetCount !== wallTargetCount
      || this.uiState.hasLocalTarget !== hasLocalTarget
    ) {
      this.uiState = {
        ...this.uiState,
        targetsVersion: nextVersion,
        targetCount: descriptors.length,
        wallTargetCount,
        hasLocalTarget,
      };
      this.emitUi();
    }
    if (listChanged) {
      for (const listener of this.targetListeners) listener();
      for (const listener of this.topologyListeners) listener(descriptors);
    }
  }

  private refreshHighlightSnapshot(hostKey: string): void {
    const nextHighlight = this.highlights.get(hostKey) ?? 'idle';
    const slot = this.wallTargets.get(hostKey)?.slot ?? null;
    const target = this.getRegisteredTarget(hostKey);
    const focused = Boolean(
      this.uiState.focusedTargetId
      && (
        this.uiState.focusedTargetId === hostKey
        || (target && (
          this.uiState.focusedTargetId === target.hostKey
          || this.uiState.focusedTargetId === target.serverId
          || this.uiState.focusedTargetId === target.nodeId
        ))
      ),
    );
    const prev = this.highlightSnapshots.get(hostKey);
    if (prev && prev.highlight === nextHighlight && prev.slot === slot && prev.focused === focused) {
      return;
    }
    this.highlightSnapshots.set(hostKey, { highlight: nextHighlight, slot, focused });
    const listeners = this.highlightListeners.get(hostKey);
    if (listeners) {
      for (const listener of listeners) listener();
    }
  }

  getTargetHighlightState(hostKey: string): LiveTargetHighlightState {
    if (!this.highlightSnapshots.has(hostKey)) {
      this.refreshHighlightSnapshot(hostKey);
    }
    return this.highlightSnapshots.get(hostKey) ?? DEFAULT_HIGHLIGHT;
  }

  subscribeTargetHighlight(hostKey: string, listener: Listener): () => void {
    let set = this.highlightListeners.get(hostKey);
    if (!set) {
      set = new Set();
      this.highlightListeners.set(hostKey, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.highlightListeners.delete(hostKey);
    };
  }

  patchState(patch: Partial<LiveControlUiState>): void {
    let changed = false;
    const next: LiveControlUiState = { ...this.uiState };
    for (const [k, v] of Object.entries(patch) as Array<[keyof LiveControlUiState, unknown]>) {
      if (!Object.is(next[k], v)) {
        (next as unknown as Record<string, unknown>)[k] = v;
        changed = true;
      }
    }
    if (!changed) return;
    const prevFocus = this.uiState.focusedTargetId;
    this.uiState = next;
    this.emitUi();
    if (prevFocus !== next.focusedTargetId) {
      for (const key of new Set([
        ...this.wallTargets.keys(),
        ...this.panelTargets.keys(),
        ...this.highlightListeners.keys(),
      ])) {
        this.refreshHighlightSnapshot(key);
      }
    }
  }

  setTargetHighlight(hostKey: string | null, highlight: LiveControlTargetHighlight): void {
    if (!hostKey) {
      const affected = [...this.highlights.keys()];
      this.highlights.clear();
      for (const key of affected) this.refreshHighlightSnapshot(key);
      return;
    }
    const target = this.getRegisteredTarget(hostKey);
    const canonicalKey = target?.hostKey ?? hostKey;
    if (highlight === 'idle') this.highlights.delete(canonicalKey);
    else this.highlights.set(canonicalKey, highlight);
    this.refreshHighlightSnapshot(canonicalKey);
  }

  clearAllHighlights(): void {
    this.setTargetHighlight(null, 'idle');
  }

  setEphemeralApiKey(
    profile: { id: string; provider: LiveControlProviderType; endpointUrl: string },
    apiKey: string | null,
  ): void {
    const trimmed = apiKey?.trim() ?? '';
    if (!trimmed) {
      this.ephemeralApiKeys.delete(profile.id);
      return;
    }
    this.ephemeralApiKeys.set(profile.id, {
      apiKey: trimmed,
      provider: profile.provider,
      endpointUrl: profile.endpointUrl.trim(),
      accountScope: this.accountScope,
    });
  }

  getEphemeralApiKey(
    profile: { id: string; provider: LiveControlProviderType; endpointUrl: string },
  ): string | undefined {
    const entry = this.ephemeralApiKeys.get(profile.id);
    if (!entry) return undefined;
    if (
      entry.accountScope !== this.accountScope
      || entry.provider !== profile.provider
      || entry.endpointUrl !== profile.endpointUrl.trim()
    ) {
      this.ephemeralApiKeys.delete(profile.id);
      return undefined;
    }
    return entry.apiKey;
  }

  pruneEphemeralApiKeys(profiles: ReadonlyArray<{ id: string; provider: LiveControlProviderType; endpointUrl: string }>): void {
    const byId = new Map(profiles.map((p) => [p.id, p]));
    for (const [id, entry] of this.ephemeralApiKeys.entries()) {
      const match = byId.get(id);
      if (
        !match
        || entry.accountScope !== this.accountScope
        || entry.provider !== match.provider
        || entry.endpointUrl !== match.endpointUrl.trim()
      ) {
        this.ephemeralApiKeys.delete(id);
      }
    }
  }

  setConfirmFleetBroadcast(enabled: boolean): void {
    writeStorage(CONFIRM_BROADCAST_PREF_KEY, String(enabled));
    this.patchState({ confirmFleetBroadcast: enabled });
  }

  setHeadphoneFullDuplex(enabled: boolean): void {
    writeStorage(HEADPHONE_FULL_DUPLEX_PREF_KEY, String(enabled));
    this.patchState({ headphoneFullDuplex: enabled });
  }

  setCarouselIntervalMs(ms: number): void {
    const clamped = Math.max(1_000, Math.min(30_000, Math.round(ms)));
    writeStorage(CAROUSEL_INTERVAL_PREF_KEY, String(clamped));
    this.patchState({ carouselIntervalMs: clamped });
  }

  setManualLocalNodeId(nodeId: string | null): void {
    const normalized = nodeId?.trim() || null;
    writeStorage(LOCAL_NODE_PREF_KEY, normalized);
    this.patchState({ manualLocalNodeId: normalized, localNodeError: null });
    this.syncLocalFocusIfActive();
    this.emitTargets();
  }

  private syncLocalFocusIfActive(): void {
    const local = this.getLocalTarget();
    const identity = local
      ? `${local.hostKey}\0${local.serverId}\0${local.accountUserId ?? ''}`
      : '';
    if (identity !== this.lastLocalIdentity) {
      this.lastLocalIdentity = identity;
      for (const listener of this.localTargetListeners) listener(local);
    }
    if (this.uiState.viewMode !== 'local') return;
    this.patchState({ focusedTargetId: local?.hostKey ?? null });
  }

  registerWallTarget(target: Omit<RegisteredLiveTarget, 'kind'>): () => void {
    const entry: RegisteredLiveTarget = { ...target, kind: 'wall', os: normalizeOs(target.os) };
    this.wallTargets.set(entry.hostKey, entry);
    this.refreshHighlightSnapshot(entry.hostKey);
    this.emitTargets();
    return () => {
      const current = this.wallTargets.get(entry.hostKey);
      if (current === entry) {
        this.wallTargets.delete(entry.hostKey);
        this.highlights.delete(entry.hostKey);
        this.refreshHighlightSnapshot(entry.hostKey);
        this.emitTargets();
      }
    };
  }

  registerPanelTarget(target: Omit<RegisteredLiveTarget, 'kind'>): () => void {
    const entry: RegisteredLiveTarget = { ...target, kind: 'panel', os: normalizeOs(target.os) };
    this.panelTargets.set(entry.hostKey, entry);
    this.refreshHighlightSnapshot(entry.hostKey);
    this.emitTargets();
    return () => {
      const current = this.panelTargets.get(entry.hostKey);
      if (current === entry) {
        this.panelTargets.delete(entry.hostKey);
        this.refreshHighlightSnapshot(entry.hostKey);
        this.emitTargets();
      }
    };
  }

  getWallTargets(): RegisteredLiveTarget[] {
    return [...this.wallTargets.values()].sort((a, b) => (a.slot ?? 999) - (b.slot ?? 999));
  }

  private getPcAppLocalNodeId(): string | null {
    const status = this.uiState.localNodeStatus;
    if (!status) return null;
    return status.localBoundServerId?.trim() || status.nodeId?.trim() || null;
  }

  getLocalTarget(): RegisteredLiveTarget | null {
    const manual = this.uiState.manualLocalNodeId?.trim() || null;
    const status = this.uiState.localNodeStatus;
    const pcLocalId = this.getPcAppLocalNodeId();
    const resolvedId = manual || pcLocalId;
    if (!resolvedId) return null;
    const match = this.findByIdOrNode(resolvedId);
    return {
      hostKey: match?.hostKey ?? resolvedId,
      serverId: match?.serverId ?? status?.localBoundServerId ?? resolvedId,
      nodeId: match?.nodeId ?? status?.nodeId ?? (resolvedId.startsWith('node_') ? resolvedId : undefined),
      accountUserId: match?.accountUserId ?? null,
      displayName: match?.displayName ?? '#0',
      os: match?.os ?? null,
      online: match?.online ?? true,
      canView: match?.canView ?? true,
      canExecute: match?.canExecute ?? true,
      kind: 'local',
      slot: 0,
      controlMode: 'rcu',
    };
  }

  private findByIdOrNode(id: string): RegisteredLiveTarget | undefined {
    for (const map of [this.panelTargets, this.wallTargets, this.discoveredTargets]) {
      const direct = map.get(id);
      if (direct) return direct;
      for (const item of map.values()) {
        if (item.serverId === id || item.nodeId === id) return item;
      }
    }
    return undefined;
  }

  getRegisteredTarget(ref: string): RegisteredLiveTarget | undefined {
    const trimmed = ref.trim();
    if (!trimmed) return undefined;
    const lower = trimmed.toLowerCase();
    if (lower === '#0' || lower === '0' || lower === 'local' || lower === 'this-computer') {
      return this.getLocalTarget() ?? undefined;
    }
    const slotMatch = trimmed.match(/^#?(\d+)$/);
    if (slotMatch) {
      const slotNum = Number(slotMatch[1]);
      if (slotNum === 0) return this.getLocalTarget() ?? undefined;
      for (const item of this.wallTargets.values()) {
        if (item.slot === slotNum) return item;
      }
    }
    const exact = this.findByIdOrNode(trimmed);
    if (exact) return exact;
    const all = this.getAllRegisteredTargets();
    const nameExact = all.find((item) => item.displayName.trim().toLowerCase() === lower);
    if (nameExact) return nameExact;
    // Fuzzy slot prefix emitted by realtime models (e.g. "#1 m3-mac (online)").
    // Runs only after exact ID/name matches so real names starting with "#N" still win.
    const fuzzySlotMatch = trimmed.match(/^#(\d+)(?:\s+.*)?$/);
    if (fuzzySlotMatch) {
      const slotNum = Number(fuzzySlotMatch[1]);
      if (slotNum === 0) return this.getLocalTarget() ?? undefined;
      for (const item of this.wallTargets.values()) {
        if (item.slot === slotNum) return item;
      }
      // Explicit #slot syntax with no matching slot must fail closed instead of substring-matching trailing words.
      return undefined;
    }
    return all.find((item) => item.displayName.toLowerCase().includes(lower));
  }

  getAllRegisteredTargets(): RegisteredLiveTarget[] {
    const merged = new Map<string, RegisteredLiveTarget>();
    for (const item of this.discoveredTargets.values()) merged.set(item.hostKey, item);
    for (const item of this.wallTargets.values()) merged.set(item.hostKey, item);
    for (const item of this.panelTargets.values()) {
      const existing = merged.get(item.hostKey);
      merged.set(item.hostKey, existing ? { ...existing, ...item, slot: existing.slot ?? item.slot } : item);
    }
    return [...merged.values()].sort((a, b) => (a.slot ?? 999) - (b.slot ?? 999));
  }

  listTargets(): LiveControlTargetDescriptor[] {
    const descriptors: LiveControlTargetDescriptor[] = [];
    const seenKeys = new Set<string>();
    const local = this.getLocalTarget();
    if (local) {
      seenKeys.add(local.hostKey);
      descriptors.push({
        id: local.hostKey,
        selector: '#0',
        name: local.displayName,
        serverId: local.serverId,
        nodeId: local.nodeId,
        os: local.os ?? null,
        online: local.online,
        canView: local.canView,
        canExecute: local.canExecute,
        width: local.width,
        height: local.height,
        highlight: this.highlights.get(local.hostKey) ?? 'idle',
      });
    }
    for (const item of this.getAllRegisteredTargets()) {
      if (seenKeys.has(item.hostKey)) continue;
      seenKeys.add(item.hostKey);
      const video = item.getVideoElement?.();
      const width = video && video.videoWidth > 0 ? video.videoWidth : item.width;
      const height = video && video.videoHeight > 0 ? video.videoHeight : item.height;
      descriptors.push({
        id: item.hostKey,
        selector: item.slot !== undefined ? `#${item.slot}` : item.hostKey,
        name: item.displayName,
        serverId: item.serverId,
        nodeId: item.nodeId,
        os: item.os ?? null,
        online: item.online,
        canView: item.canView,
        canExecute: item.canExecute,
        width,
        height,
        highlight: this.highlights.get(item.hostKey) ?? 'idle',
      });
    }
    return descriptors;
  }

  syncDiscoveredMachines(machines: readonly MachineListItem[]): void {
    this.discoveredTargets.clear();
    for (const m of machines) {
      const hostKey = remoteDesktopHostKey(m);
      this.discoveredTargets.set(hostKey, {
        hostKey,
        serverId: m.serverId,
        nodeId: m.nodeId,
        accountUserId: m.accountUserId ?? null,
        displayName: m.displayName || m.nodeId || m.serverId,
        os: normalizeOs(m.os),
        online: m.online,
        canView: true,
        canExecute: m.execEnabled !== false,
        kind: 'discovered',
        controlMode: 'rcu',
      });
    }
    this.syncLocalFocusIfActive();
    this.emitTargets();
  }

  async refreshControllableMachines(): Promise<MachineListItem[]> {
    const startEpoch = this.accountEpoch;
    try {
      const machines = await listControllableMachines();
      if (startEpoch !== this.accountEpoch) return [];
      this.syncDiscoveredMachines(machines);
      return machines;
    } catch {
      return [];
    }
  }

  async ensureLocalNodeStatus(): Promise<PcAppLocalNodeStatus | null> {
    const bridge = getPcAppBridge()?.localNode;
    if (!bridge?.getStatus) return null;
    const startEpoch = this.accountEpoch;
    if (!this.localNodeBridgeUnsub && bridge.onChanged) {
      this.localNodeBridgeUnsub = bridge.onChanged((status) => {
        this.patchState({ localNodeStatus: status, localNodeInstalling: status.installing });
        this.syncLocalFocusIfActive();
        this.emitTargets();
      });
    }
    if (!this.localNodeInitPromise) {
      this.localNodeInitPromise = bridge.getStatus()
        .then((status) => {
          if (startEpoch !== this.accountEpoch) return null;
          this.patchState({ localNodeStatus: status, localNodeInstalling: status.installing, localNodeError: null });
          this.syncLocalFocusIfActive();
          this.emitTargets();
          return status;
        })
        .catch(() => null)
        .finally(() => {
          this.localNodeInitPromise = null;
        });
    }
    return this.localNodeInitPromise;
  }

  async installLocalNode(): Promise<boolean> {
    const bridge = getPcAppBridge()?.localNode;
    if (!bridge?.installThisComputer) return false;
    const startEpoch = this.accountEpoch;
    this.patchState({ localNodeInstalling: true, localNodeError: null });
    try {
      const result = await bridge.installThisComputer();
      if (startEpoch !== this.accountEpoch) return false;
      if (result.ok) {
        await this.ensureLocalNodeStatus();
        await this.refreshControllableMachines();
        this.patchState({ localNodeInstalling: false, localNodeError: null });
        return true;
      }
      this.patchState({ localNodeInstalling: false, localNodeError: result.errorCode });
      return false;
    } catch (err) {
      if (startEpoch !== this.accountEpoch) return false;
      this.patchState({
        localNodeInstalling: false,
        localNodeError: err instanceof Error ? err.message : 'install_failed',
      });
      return false;
    }
  }

  appendTranscript(role: LiveControlTranscriptEntry['role'], text: string, final: boolean): void {
    const current = this.uiState.transcript;
    const last = current[current.length - 1];
    if (!text && final) {
      if (last && last.role === role && !last.final) {
        const next = [
          ...current.slice(0, -1),
          { ...last, final: true, timestamp: Date.now() },
        ];
        this.patchState({ transcript: next });
      }
      return;
    }
    let next: LiveControlTranscriptEntry[];
    if (last && last.role === role && !last.final) {
      next = [
        ...current.slice(0, -1),
        { ...last, text: final ? text : last.text + text, final, timestamp: Date.now() },
      ];
    } else {
      next = [
        ...current.slice(-(MAX_TRANSCRIPT_ENTRIES - 1)),
        { id: this.nextId('tr'), role, text, final, timestamp: Date.now() },
      ];
    }
    this.patchState({ transcript: next });
  }

  appendActionLog(entry: Omit<LiveControlActionLogEntry, 'id' | 'timestamp'>): void {
    const next: LiveControlActionLogEntry[] = [
      ...this.uiState.actionLog.slice(-(MAX_ACTION_LOG_ENTRIES - 1)),
      { ...entry, id: this.nextId('act'), timestamp: Date.now() },
    ];
    this.patchState({ actionLog: next });
  }

  resetAccountState(): void {
    this.accountEpoch += 1;
    this.accountScope = 'default';
    for (const handler of this.resetHandlers) {
      try {
        handler();
      } catch {
        // Keep tearing down remaining listeners.
      }
    }
    this.ephemeralApiKeys.clear();
    this.highlights.clear();
    this.panelTargets.clear();
    this.wallTargets.clear();
    this.discoveredTargets.clear();
    this.highlightSnapshots.clear();
    this.setMicLevel(0, false);
    if (this.localNodeBridgeUnsub) {
      this.localNodeBridgeUnsub();
      this.localNodeBridgeUnsub = null;
    }
    const base = createInitialUiState();
    this.uiState = {
      ...base,
      manualLocalNodeId: null,
      wallTargetCount: 0,
      targetCount: 0,
      hasLocalTarget: false,
    };
    this.lastTargetsFingerprint = '';
    this.lastLocalIdentity = '';
    this.targetsSnapshot = [];
    writeStorage(LOCAL_NODE_PREF_KEY, null);
    this.emitUi();
    for (const key of this.highlightListeners.keys()) this.refreshHighlightSnapshot(key);
    this.emitTargets();
  }
}

export const liveControlFleetRegistry = new LiveControlFleetRegistry();
