/**
 * Singleton Live Control session hub coordinating vision capture, audio I/O,
 * tool execution, pluggable provider lifecycle, and Preact leaf hooks.
 *
 * Isolation invariants:
 * - Every connection attempt bumps `sessionEpoch`; stale callbacks, frames,
 *   transcripts, errors, and tool calls from older epochs are discarded.
 * - Remote `disconnected` / `error`, explicit `disconnect()`, failed connect,
 *   and account reset all flow through the same idempotent cleanup path, which
 *   stops vision, mic/speaker, timers, and queued/in-flight actions.
 * - Ephemeral API keys are persisted in memory only AFTER `saveConfig()` succeeds
 *   and pruned whenever profiles change provider/endpoint/account.
 */
import { useSyncExternalStore } from 'preact/compat';
import {
  LIVE_CONTROL_P2P_DEFAULT_PORT,
  LIVE_CONTROL_P2P_DEFAULT_WS_PATH,
  LIVE_CONTROL_P2P_ERROR,
} from '@shared/live-control-p2p.js';
import {
  buildLiveControlToolSchemas,
  type LiveChatMediaMode,
  type LiveControlProvider,
  type LiveControlTargetDescriptor,
  type LiveControlToolName,
  type LiveControlViewMode,
} from '@shared/live-control.js';
import type { LiveControlVoiceSummaryMediaMode } from '@shared/live-control-voice-summary.js';
import { getLiveControlConfig, saveLiveControlConfig, type LiveControlConfigUpdate } from '../../api/live-control.js';
import {
  liveControlFleetRegistry,
  type LiveControlEntryContext,
  type LiveControlUiState,
  type LiveMicLevelSnapshot,
  type LiveTargetHighlightState,
} from './fleet-registry.js';
import { canUseLocalLiveControl } from './capabilities.js';
import { P2pRealtimeWebSocket } from './p2p-realtime-socket.js';
import { VisionSourceRouter } from './vision-router.js';
import { LiveControlActionExecutor } from './control-executor.js';
import { LiveAudioIo } from './audio-io.js';
import {
  isSameBoundChatIdentity,
  liveControlBrainBridge,
  type BrainTargetScope,
} from './brain-bridge.js';
import { createLiveControlProvider } from './provider-registry.js';
import {
  ChatMediaCaptureController,
  canShareLocalScreenInChat,
  canUseCameraInChat,
} from './chat-media-capture.js';
import { buildChatSystemPrompt } from './chat-history-bridge.js';

const TRANSIENT_MODEL_TOOL_PARSE_ERROR_PATTERNS: readonly RegExp[] = [
  /only\s+<param>\s+is\s+allowed\s+inside\s+<function>/i,
  /unexpected\s+tag\s+inside\s+<function>/i,
  /\binside\s+<function>/i,
  /\binside\s+<param>/i,
  /(?:^|[^A-Za-z0-9])invalid[\s_-]*tool[\s_-]*call(?:[\s_-]+(?:error|failed|failure|syntax|xml|parse))*(?=$|[^A-Za-z0-9_])/i,
  /(?:^|[^A-Za-z0-9])malformed[\s_-]*tool(?:[\s_-]+(?:call|xml|args?|arguments?|syntax|parse|error|failed|failure))*(?=$|[^A-Za-z0-9_])/i,
  /(?:^|[^A-Za-z0-9])tool[\s_-]*call[^\n]*?(?:^|[\s_-])parse(?:[\s_-]+(?:error|failed|failure))*(?=$|[^A-Za-z0-9_])/i,
  /(?:^|[^A-Za-z0-9])fc[\s_-]*parse(?:[\s_-]+(?:error|failed|failure))*(?=$|[^A-Za-z0-9_])/i,
];

/**
 * Returns true for non-fatal single-turn model tool-XML parser jitter that
 * should be logged rather than pinned to the user-facing error banner.
 */
export function isTransientModelToolParseError(message: string): boolean {
  if (!message) return false;
  return TRANSIENT_MODEL_TOOL_PARSE_ERROR_PATTERNS.some((re) => re.test(message));
}

export interface SaveLiveControlConfigOptions {
  pendingKeys?: ReadonlyArray<{
    id: string;
    apiKey?: string | null;
    clearApiKey?: boolean;
  }>;
}

export interface OpenLiveControlDockOptions {
  entryContext?: LiveControlEntryContext;
}

const LOCAL_DISPLAY_FALLBACK_REASONS = new Set([
  'display_media_denied',
  'display_media_unsupported',
  'display_media_needs_gesture',
  'display_share_ended',
]);

export class LiveControlSessionHub {
  readonly visionRouter = new VisionSourceRouter();
  readonly executor: LiveControlActionExecutor;
  private audioIo: LiveAudioIo | null = null;
  private provider: LiveControlProvider | null = null;
  private chatMedia: ChatMediaCaptureController | null = null;
  private activeCallMeta: {
    callId: string;
    startedAt: number;
    usedMediaModes: Set<LiveControlVoiceSummaryMediaMode>;
    provider: string | null;
    model: string | null;
  } | null = null;
  private frameUnsub: (() => void) | null = null;
  private sourceChangeUnsub: (() => void) | null = null;
  private topologyUnsub: (() => void) | null = null;
  private resumeUnsub: (() => void) | null = null;
  private configLoaded = false;
  private lastTopologyFingerprint = '';
  private sessionEpoch = 0;
  private stopEpoch = 0;
  private openChatIntentSeq = 0;
  private cleanupPromise: Promise<void> | null = null;

  constructor() {
    this.executor = new LiveControlActionExecutor({
      visionRouter: this.visionRouter,
      brainHandlers: {
        dispatchToBrain: (args) => liveControlBrainBridge.dispatchToBrain(args),
        queryTaskStatus: (args) => liveControlBrainBridge.queryTaskStatus(args),
        stopTask: (args) => liveControlBrainBridge.stopTask(args),
        getSessionHistory: (args) => liveControlBrainBridge.getSessionHistory(args),
      },
      onPreempt: (target, hostKey) => {
        this.audioIo?.interrupt();
        liveControlFleetRegistry.patchState({ assistantSpeaking: false });
        liveControlBrainBridge.notifyAudioIdle();
        if (this.provider?.sendText) {
          void this.provider.sendText(
            `Human took manual control of ${target?.displayName ?? hostKey}. Stop sending actions to that machine immediately.`,
          ).catch(() => {});
        }
      },
    });
    liveControlFleetRegistry.registerResetHandler(() => {
      this.configLoaded = false;
      this.sessionEpoch += 1;
      this.chatMedia?.resetForAccountSwitch();
      liveControlBrainBridge.clearPinnedChatSession();
      liveControlBrainBridge.clearPendingVoiceSummariesForAccountReset();
      void this.cleanupSession('idle', null, null, { persistVoiceSummary: false });
    });
  }

  private ensureChatMediaController(): ChatMediaCaptureController {
    if (!this.chatMedia) {
      this.chatMedia = new ChatMediaCaptureController({
        onFrame: (frame) => {
          if (this.provider && liveControlFleetRegistry.getState().entryContext === 'chat') {
            void this.provider.sendVisionFrame(frame).catch(() => {});
          }
        },
        onStateChange: (snapshot) => {
          const prevMode = liveControlFleetRegistry.getState().chatMediaMode;
          liveControlFleetRegistry.patchState({
            chatMediaMode: snapshot.mode,
            chatCameraFacing: snapshot.facing,
            chatMediaNotice: snapshot.notice,
            chatPreviewStream: snapshot.previewStream,
            chatPreviewSnapshotUrl: snapshot.previewSnapshotUrl,
          });
          if (prevMode !== 'audio' && snapshot.mode === 'audio') {
            (this.provider as { invalidateVisionFrame?: () => void } | null)?.invalidateVisionFrame?.();
            void Promise.resolve(this.provider?.setInputMode?.('audio')).catch(() => {});
          }
        },
        captureFallbackScreen: canUseLocalLiveControl()
          ? async () => {
              const local = liveControlFleetRegistry.getLocalTarget();
              if (!local) return null;
              return this.visionRouter.captureFrame(local.hostKey, { maxWidth: 864, quality: 0.72 });
            }
          : undefined,
      });
    }
    return this.chatMedia;
  }

  openChatCall(
    sessionName: string,
    label?: string,
    scope?: BrainTargetScope | null,
    options?: { autoConnect?: boolean },
  ): boolean {
    const cleanName = sessionName.trim();
    if (!cleanName) return false;
    if (!liveControlBrainBridge.canWriteVoiceSummaryForScope(scope)) return false;

    const prevState = liveControlFleetRegistry.getState();
    const isActiveSession = prevState.connectionState === 'connected' || prevState.connectionState === 'connecting';
    const resolvedScope = scope ?? liveControlBrainBridge.getCurrentScope();
    const targetIdentity = {
      sessionName: cleanName,
      serverId: resolvedScope?.serverId ?? null,
      externalRelayOrigin: resolvedScope?.externalRelayOrigin ?? null,
      accountUserId: resolvedScope?.accountUserId ?? null,
      shareTargetKey: resolvedScope?.shareTargetKey ?? null,
    };

    // Active chat call: rebind in place if target changed, keeping live media/audio consistent.
    if (prevState.open && prevState.entryContext === 'chat' && isActiveSession) {
      if (!isSameBoundChatIdentity(prevState.boundChatSession, targetIdentity)) {
        return this.rebindChatSession(cleanName, label, scope);
      }
      return true;
    }

    // Switching from desktop/wall/local into chat: serialize cleanup -> pin -> connect
    // so an in-flight desktop teardown can never swallow the new chat connection or overwrite state.
    const myIntent = ++this.openChatIntentSeq;
    const myAccountEpoch = liveControlFleetRegistry.getAccountEpoch();
    const shouldAutoConnect = options?.autoConnect !== false;

    const finalizeOpenChat = () => {
      if (myIntent !== this.openChatIntentSeq || myAccountEpoch !== liveControlFleetRegistry.getAccountEpoch()) {
        return false;
      }
      const pinned = liveControlBrainBridge.pinChatSession(cleanName, label, scope);
      if (!pinned) return false;
      const hasLocalFallback = Boolean(canUseLocalLiveControl() && liveControlFleetRegistry.getLocalTarget());
      liveControlFleetRegistry.patchState({
        open: true,
        entryContext: 'chat',
        viewMode: 'chat',
        focusedTargetId: null,
        chatMediaMode: 'audio',
        chatMediaNotice: null,
        chatPreviewStream: null,
        chatPreviewSnapshotUrl: null,
        chatCanUseCamera: canUseCameraInChat(),
        chatCanShareScreen: canShareLocalScreenInChat({ hasLocalNodeFallback: hasLocalFallback }),
        lastError: null,
        lastFallbackReason: null,
        localScreenDenied: false,
        activeCallId: null,
      });
      const startConnectIfIdle = () => {
        if (myIntent !== this.openChatIntentSeq || myAccountEpoch !== liveControlFleetRegistry.getAccountEpoch()) {
          return;
        }
        const cur = liveControlFleetRegistry.getState();
        if (!cur.open || cur.entryContext !== 'chat') return;
        if (cur.connectionState === 'connected' || cur.connectionState === 'connecting') return;
        if (cur.profiles.length > 0) {
          void this.connect();
        } else {
          liveControlFleetRegistry.patchState({ settingsOpen: true });
        }
      };
      if (!this.configLoaded) {
        void this.loadConfig().then(() => {
          if (shouldAutoConnect) startConnectIfIdle();
        });
      } else if (shouldAutoConnect) {
        startConnectIfIdle();
      }
      return true;
    };

    const needsCleanup = (prevState.entryContext !== 'chat' && (this.provider !== null || isActiveSession))
      || this.cleanupPromise !== null;
    if (needsCleanup) {
      this.sessionEpoch += 1;
      const shouldTeardownPrev = prevState.entryContext !== 'chat' && (this.provider !== null || isActiveSession);
      const pendingCleanup = shouldTeardownPrev
        ? this.cleanupSession('idle', null, null, {
            releaseLocalStream: true,
            clearTransient: true,
            persistVoiceSummary: false,
          })
        : this.cleanupPromise!;
      void pendingCleanup.then(() => {
        finalizeOpenChat();
      });
      return true;
    }

    return finalizeOpenChat();
  }

  async setChatMediaMode(nextMode: LiveChatMediaMode): Promise<void> {
    const cur = liveControlFleetRegistry.getState();
    if (cur.entryContext !== 'chat') return;
    const prevMode = cur.chatMediaMode;
    const controller = this.ensureChatMediaController();
    const res = await controller.setMode(nextMode);
    if (!res.ok) {
      if (prevMode !== 'audio') {
        (this.provider as { invalidateVisionFrame?: () => void } | null)?.invalidateVisionFrame?.();
        void Promise.resolve(this.provider?.setInputMode?.('audio')).catch(() => {});
      }
      return;
    }
    if (nextMode !== 'audio' && this.activeCallMeta) {
      this.activeCallMeta.usedMediaModes.add(nextMode);
    }
    if (prevMode === 'audio' && nextMode !== 'audio') {
      void Promise.resolve(this.provider?.setInputMode?.('multimodal')).catch(() => {});
    } else if (prevMode !== 'audio' && nextMode !== 'audio' && prevMode !== nextMode) {
      // camera <-> screen stays in multimodal: swap frame source in place with zero reconnect.
      (this.provider as { invalidateVisionFrame?: () => void } | null)?.invalidateVisionFrame?.();
    }
  }

  async flipChatCamera(): Promise<void> {
    if (liveControlFleetRegistry.getState().entryContext !== 'chat') return;
    const controller = this.ensureChatMediaController();
    await controller.flipCamera();
    (this.provider as { invalidateVisionFrame?: () => void } | null)?.invalidateVisionFrame?.();
  }

  dismissChatMediaNotice(): void {
    liveControlFleetRegistry.patchState({ chatMediaNotice: null });
  }

  rebindChatSession(sessionName: string, label?: string, scope?: BrainTargetScope | null): boolean {
    const cleanName = sessionName.trim();
    if (!cleanName) return false;
    if (!liveControlBrainBridge.canWriteVoiceSummaryForScope(scope)) return false;
    const pinned = liveControlBrainBridge.pinChatSession(cleanName, label, scope);
    if (!pinned) return false;
    const seed = liveControlBrainBridge.buildInitialChatHistorySeed(pinned.sessionName, pinned.label);
    const nextPrompt = buildChatSystemPrompt(pinned.label, pinned.sessionName);
    this.provider?.updateChatContext?.({
      systemPromptOverride: nextPrompt,
      initialContextSummary: seed,
    });
    if (this.provider?.sendText && this.provider.isReady?.() !== false) {
      const notice = seed
        ? `Conversation rebound to chat session "${pinned.label}" (${pinned.sessionName}).\n${seed}`
        : `Conversation rebound to chat session "${pinned.label}" (${pinned.sessionName}).`;
      void this.provider.sendText(notice).catch(() => {});
    }
    return true;
  }

  openDock(
    initialMode?: LiveControlViewMode,
    initialTargetId?: string,
    options?: OpenLiveControlDockOptions,
  ): void {
    const canLocal = canUseLocalLiveControl();
    const rawContext: LiveControlEntryContext = options?.entryContext
      ?? (initialMode === 'local'
        ? 'local'
        : (initialMode === 'wall_grid' || initialMode === 'carousel' ? 'wall' : 'single_remote'));
    const entryContext: LiveControlEntryContext = (!canLocal && rawContext === 'local')
      ? 'single_remote'
      : rawContext;
    const requestedMode: LiveControlViewMode | undefined = (!canLocal && initialMode === 'local')
      ? (entryContext === 'wall' ? 'wall_grid' : 'single')
      : initialMode;
    const prevState = liveControlFleetRegistry.getState();
    // Switching from chat mode back into remote desktop/wall/local: settle & release chat capture and pin.
    this.openChatIntentSeq += 1;
    if (prevState.entryContext === 'chat') {
      this.sessionEpoch += 1;
      void this.cleanupSession('idle', null, null, {
        releaseLocalStream: true,
        clearTransient: true,
        persistVoiceSummary: true,
      });
      liveControlBrainBridge.clearPinnedChatSession();
    }
    const clearFallback = entryContext !== 'local'
      && prevState.lastFallbackReason !== null
      && LOCAL_DISPLAY_FALLBACK_REASONS.has(prevState.lastFallbackReason);
    liveControlFleetRegistry.patchState({
      open: true,
      entryContext,
      lastError: null,
      ...(entryContext !== 'local'
        ? {
            localScreenDenied: false,
            ...(clearFallback ? { lastFallbackReason: null } : {}),
          }
        : {}),
    });
    if (canLocal) {
      void liveControlFleetRegistry.ensureLocalNodeStatus();
    }
    void liveControlFleetRegistry.refreshControllableMachines();
    if (!this.configLoaded) {
      void this.loadConfig();
    }
    if (requestedMode) {
      this.visionRouter.setViewMode(requestedMode, initialTargetId);
    } else if (initialTargetId) {
      this.visionRouter.setViewMode('single', initialTargetId);
    } else if (!canLocal && prevState.viewMode === 'local') {
      this.visionRouter.setViewMode('single');
    }
  }

  notifyActiveRemoteDesktop(hostKey: string): void {
    if (!hostKey) return;
    const state = liveControlFleetRegistry.getState();
    if (!state.open || state.entryContext !== 'single_remote') return;
    if (state.focusedTargetId === hostKey && state.viewMode === 'single') return;
    this.visionRouter.setViewMode('single', hostKey);
  }

  closeDock(): void {
    this.openChatIntentSeq += 1;
    void this.disconnect();
    this.chatMedia?.stop(true);
    liveControlBrainBridge.clearPinnedChatSession();
    liveControlFleetRegistry.patchState({ open: false, settingsOpen: false, activeCallId: null });
  }

  setSettingsOpen(open: boolean): void {
    liveControlFleetRegistry.patchState({ settingsOpen: open });
    if (open && !this.configLoaded) {
      void this.loadConfig();
    }
  }

  switchView(mode: LiveControlViewMode, targetId?: string): void {
    if (mode === 'local' && !canUseLocalLiveControl()) {
      return;
    }
    const res = this.visionRouter.setViewMode(mode, targetId);
    if (!res.ok) {
      liveControlFleetRegistry.patchState({ lastError: res.error });
    }
  }

  async requestLocalScreenShare(): Promise<boolean> {
    if (!canUseLocalLiveControl()) return false;
    return this.visionRouter.requestLocalScreenShare();
  }

  preemptTarget(hostKey: string): void {
    if (liveControlFleetRegistry.getState().connectionState !== 'connected') return;
    this.audioIo?.interrupt();
    liveControlFleetRegistry.patchState({ assistantSpeaking: false });
    liveControlBrainBridge.notifyAudioIdle();
    this.executor.preemptTarget(hostKey);
  }

  async loadConfig(): Promise<void> {
    const accountEpoch = liveControlFleetRegistry.getAccountEpoch();
    try {
      const res = await getLiveControlConfig();
      if (accountEpoch !== liveControlFleetRegistry.getAccountEpoch()) return;
      if (res.ok) {
        this.configLoaded = true;
        liveControlFleetRegistry.pruneEphemeralApiKeys(res.profiles);
        liveControlFleetRegistry.patchState({
          activeProfileId: res.activeProfileId,
          profiles: res.profiles,
          configLoaded: true,
          lastError: null,
        });
      }
    } catch (err) {
      if (accountEpoch !== liveControlFleetRegistry.getAccountEpoch()) return;
      liveControlFleetRegistry.patchState({
        lastError: err instanceof Error ? err.message : 'config_load_failed',
      });
    }
  }

  async saveConfig(
    update: LiveControlConfigUpdate,
    opts?: SaveLiveControlConfigOptions,
  ): Promise<{ ok: boolean; error?: string }> {
    const accountEpoch = liveControlFleetRegistry.getAccountEpoch();
    try {
      const res = await saveLiveControlConfig(update);
      if (accountEpoch !== liveControlFleetRegistry.getAccountEpoch()) {
        return { ok: false, error: 'account_changed' };
      }
      if (res.ok) {
        this.configLoaded = true;
        liveControlFleetRegistry.pruneEphemeralApiKeys(res.profiles);
        if (opts?.pendingKeys) {
          const savedById = new Map(res.profiles.map((p) => [p.id, p]));
          for (const keyOp of opts.pendingKeys) {
            const saved = savedById.get(keyOp.id);
            if (!saved) continue;
            if (keyOp.clearApiKey) {
              liveControlFleetRegistry.setEphemeralApiKey(saved, null);
            } else if (keyOp.apiKey?.trim()) {
              liveControlFleetRegistry.setEphemeralApiKey(saved, keyOp.apiKey.trim());
            }
          }
        }
        liveControlFleetRegistry.patchState({
          activeProfileId: res.activeProfileId,
          profiles: res.profiles,
          configLoaded: true,
          lastError: null,
        });
        return { ok: true };
      }
      return { ok: false, error: 'config_save_failed' };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'config_save_failed';
      return { ok: false, error: msg };
    }
  }

  private async cleanupSession(
    nextState: 'idle' | 'disconnected' | 'error',
    errorCode: string | null,
    detail: string | null = null,
    options?: {
      releaseLocalStream?: boolean;
      clearTransient?: boolean;
      persistVoiceSummary?: boolean;
      preservePinnedChatState?: boolean;
    },
  ): Promise<void> {
    if (this.cleanupPromise) {
      await this.cleanupPromise;
      if (
        !this.provider
        && options?.persistVoiceSummary === false
        && !options?.clearTransient
        && liveControlFleetRegistry.getState().connectionState === nextState
      ) {
        return;
      }
    }
    const run = this.runCleanupSession(nextState, errorCode, detail, options);
    this.cleanupPromise = run;
    try {
      await run;
    } finally {
      if (this.cleanupPromise === run) {
        this.cleanupPromise = null;
      }
    }
  }

  private async runCleanupSession(
    nextState: 'idle' | 'disconnected' | 'error',
    errorCode: string | null,
    detail: string | null = null,
    options?: {
      releaseLocalStream?: boolean;
      clearTransient?: boolean;
      persistVoiceSummary?: boolean;
      preservePinnedChatState?: boolean;
    },
  ): Promise<void> {
    this.stopEpoch += 1;
    const releaseLocal = options?.releaseLocalStream !== false;
    const clearTransient = options?.clearTransient === true;
    const callMeta = this.activeCallMeta;
    const transcriptSnapshot = liveControlFleetRegistry.getState().transcript;
    const dispatchCountSnapshot = liveControlBrainBridge.getPinnedChatDispatchCount();
    const shouldPersistSummary = Boolean(
      options?.persistVoiceSummary !== false
      && callMeta
      && liveControlFleetRegistry.getState().entryContext === 'chat',
    );
    this.activeCallMeta = null;
    try {
      if (shouldPersistSummary && callMeta) {
        liveControlBrainBridge.sendVoiceSummaryOnHangup({
          callId: callMeta.callId,
          startedAt: callMeta.startedAt,
          dispatchCount: dispatchCountSnapshot,
          usedMediaModes: [...callMeta.usedMediaModes],
          provider: callMeta.provider,
          model: callMeta.model,
          transcript: transcriptSnapshot,
        });
      }
      const provider = this.provider;
      this.provider = null;
      this.chatMedia?.stop(true);
      if (this.frameUnsub) {
        this.frameUnsub();
        this.frameUnsub = null;
      }
      if (this.sourceChangeUnsub) {
        this.sourceChangeUnsub();
        this.sourceChangeUnsub = null;
      }
      if (this.topologyUnsub) {
        this.topologyUnsub();
        this.topologyUnsub = null;
      }
      if (this.resumeUnsub) {
        this.resumeUnsub();
        this.resumeUnsub = null;
      }
      this.lastTopologyFingerprint = '';
      liveControlBrainBridge.unbindLiveSession({
        preservePinnedChatState: options?.preservePinnedChatState === true,
      });
      this.visionRouter.stop({ releaseLocalStream: releaseLocal });
      if (this.audioIo) {
        this.audioIo.dispose();
        this.audioIo = null;
      }
      liveControlFleetRegistry.setMicLevel(0, false);
      await this.executor.stopActions(undefined, { recordLog: false });
      if (provider) {
        await provider.disconnect().catch(() => {});
      }
      liveControlFleetRegistry.clearAllHighlights();
      const isBusyError = errorCode === LIVE_CONTROL_P2P_ERROR.PROVIDER_BUSY;
      liveControlFleetRegistry.patchState({
        connectionState: nextState,
        connectionDetail: detail,
        assistantSpeaking: false,
        pendingFleetConfirmation: null,
        activeRouteKind: null,
        lastMetrics: null,
        activeCallId: null,
        ...(!isBusyError ? { busyTakeoverPending: false, busyHostName: null } : {}),
        ...(clearTransient ? { transcript: [], actionLog: [], lastFallbackReason: null } : {}),
        ...(errorCode !== null ? { lastError: errorCode } : {}),
      });
    } finally {
      // cleanupPromise is cleared by cleanupSession wrapper.
    }
  }

  async takeoverConnect(): Promise<void> {
    const state = liveControlFleetRegistry.getState();
    const profileId = state.activeProfileId ?? state.profiles[0]?.id ?? undefined;
    liveControlFleetRegistry.patchState({ busyTakeoverPending: false, busyHostName: null });
    await this.connect(profileId, { takeover: true });
  }

  async connect(profileId?: string, options?: { takeover?: boolean }): Promise<void> {
    // Preserve an active user-initiated pre-connect local share stream across idle -> connecting.
    const preservePreConnectShare = this.provider === null
      && liveControlFleetRegistry.getState().viewMode === 'local'
      && this.visionRouter.hasActiveLocalStream();
    const myEpoch = this.sessionEpoch + 1;
    this.sessionEpoch = myEpoch;
    this.stopEpoch += 1;
    const accountEpoch = liveControlFleetRegistry.getAccountEpoch();
    await this.cleanupSession('idle', null, null, {
      releaseLocalStream: !preservePreConnectShare,
      clearTransient: false,
      persistVoiceSummary: false,
      preservePinnedChatState: liveControlFleetRegistry.getState().entryContext === 'chat',
    });
    if (this.sessionEpoch !== myEpoch || liveControlFleetRegistry.getAccountEpoch() !== accountEpoch) {
      return;
    }

    const state = liveControlFleetRegistry.getState();
    const isChatMode = state.entryContext === 'chat' && state.viewMode === 'chat';
    const pinnedChat = isChatMode ? liveControlBrainBridge.getPinnedChatSession() : null;
    if (isChatMode && pinnedChat) {
      liveControlBrainBridge.beginChatConnectWatch(myEpoch);
    }
    const chosenId = profileId ?? state.activeProfileId ?? state.profiles[0]?.id ?? null;
    const profile = state.profiles.find((p) => p.id === chosenId) ?? null;
    if (!profile) {
      liveControlBrainBridge.cancelChatConnectWatch(myEpoch);
      liveControlFleetRegistry.patchState({
        connectionState: 'error',
        lastError: 'no_profile_configured',
        settingsOpen: true,
      });
      return;
    }

    let provider: LiveControlProvider;
    try {
      provider = createLiveControlProvider(profile.provider);
    } catch (err) {
      liveControlBrainBridge.cancelChatConnectWatch(myEpoch);
      liveControlFleetRegistry.patchState({
        connectionState: 'error',
        lastError: err instanceof Error ? err.message : 'provider_unavailable',
      });
      return;
    }

    this.provider = provider;
    const audioIo = new LiveAudioIo();
    audioIo.setMuted(state.muted);
    this.audioIo = audioIo;

    const isP2pProfile = profile.transport === 'p2p' && Boolean(profile.hostServerId);
    const callId = isChatMode ? `vc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}` : null;
    this.activeCallMeta = isChatMode && callId
      ? {
          callId,
          startedAt: Date.now(),
          usedMediaModes: new Set<LiveControlVoiceSummaryMediaMode>(['audio']),
          provider: profile.provider,
          model: profile.model,
        }
      : null;
    liveControlFleetRegistry.patchState({
      activeProfileId: profile.id,
      connectionState: 'connecting',
      connectionDetail: profile.name,
      activeRouteKind: isP2pProfile ? 'unknown' : null,
      activeCallId: callId,
      busyTakeoverPending: false,
      busyHostName: null,
      lastError: null,
      lastFallbackReason: null,
    });

    const isMiniCpm = profile.provider === 'minicpm-o';
    const captureSampleRate = profile.provider === 'openai-realtime' ? 24_000 : 16_000;
    const playbackEncoding = isMiniCpm ? 'float32le' : 'int16le';
    const captureEncoding = isMiniCpm ? 'float32le' : 'int16le';
    const isCurrentEpoch = () => (
      this.sessionEpoch === myEpoch
      && liveControlFleetRegistry.getAccountEpoch() === accountEpoch
    );
    // Consume explicit takeover intent ONLY on the very first dial; retries/auto-reconnects never preempt.
    let pendingTakeover = options?.takeover === true;
    const p2pSocketFactory = isP2pProfile && profile.hostServerId
      ? () => {
          const useTakeover = pendingTakeover;
          pendingTakeover = false;
          return new P2pRealtimeWebSocket({
            hostServerId: profile.hostServerId!,
            localPort: profile.localPort ?? LIVE_CONTROL_P2P_DEFAULT_PORT,
            wsPath: profile.wsPath ?? LIVE_CONTROL_P2P_DEFAULT_WS_PATH,
            takeover: useTakeover,
            onRouteKind: (kind) => {
              if (isCurrentEpoch()) {
                liveControlFleetRegistry.patchState({ activeRouteKind: kind });
              }
            },
          });
        }
      : undefined;

    try {
      const chatSeed = isChatMode && pinnedChat
        ? liveControlBrainBridge.buildInitialChatHistorySeed(pinnedChat.sessionName, pinnedChat.label)
        : '';
      await provider.connect({
        config: profile,
        apiKey: liveControlFleetRegistry.getEphemeralApiKey(profile),
        visionSource: this.visionRouter,
        executor: this.executor,
        tools: buildLiveControlToolSchemas({ mode: isChatMode ? 'chat' : 'desktop' }),
        ...(isChatMode
          ? {
              inputModeOverride: state.chatMediaMode === 'audio' ? 'audio' : 'multimodal',
              systemPromptOverride: buildChatSystemPrompt(
                pinnedChat?.label ?? 'Chat',
                pinnedChat?.sessionName ?? 'active',
              ),
              ...(chatSeed ? { initialContextSummary: chatSeed } : {}),
            }
          : {}),
        ...(p2pSocketFactory ? { createWebSocket: p2pSocketFactory, takeover: options?.takeover === true } : {}),
        getContextSummary: () => {
          const cur = liveControlFleetRegistry.getState();
          const focused = cur.focusedTargetId
            ? (liveControlFleetRegistry.getRegisteredTarget(cur.focusedTargetId)?.displayName ?? cur.focusedTargetId)
            : null;
          return liveControlBrainBridge.buildReconnectContextSummary(cur.viewMode, focused, cur.transcript);
        },
        events: {
          onStateChange: (nextState, detail) => {
            if (!isCurrentEpoch()) return;
            if (detail === 'interrupted') {
              this.audioIo?.interrupt();
              liveControlFleetRegistry.patchState({ assistantSpeaking: false });
              liveControlBrainBridge.notifyAudioIdle();
              return;
            }
            if (detail === 'reconnecting') {
              liveControlFleetRegistry.patchState({
                connectionState: 'connecting',
                connectionDetail: 'reconnecting',
                assistantSpeaking: false,
                lastError: null,
              });
              liveControlBrainBridge.notifyAudioIdle();
              return;
            }
            if (detail === 'rolling_reconnected') {
              liveControlFleetRegistry.patchState({
                connectionState: 'connected',
                connectionDetail: profile.name,
                lastError: null,
              });
              liveControlBrainBridge.notifyProviderReady();
              return;
            }
            if ((nextState === 'disconnected' || nextState === 'error') && this.provider === provider) {
              const detailCode = detail?.trim() || null;
              const isBusy = detailCode === LIVE_CONTROL_P2P_ERROR.PROVIDER_BUSY;
              const isExhausted = detailCode === 'rolling_reconnect_exhausted';
              const errCode = nextState === 'error'
                ? (detailCode ?? 'connection_failed')
                : (isBusy || isExhausted ? detailCode : null);
              if (isBusy) {
                liveControlFleetRegistry.patchState({
                  busyTakeoverPending: true,
                  busyHostName: profile.hostDisplayName || profile.name,
                });
              }
              // Remote close / fatal error tears down timers, mic, vision, and queued actions.
              this.sessionEpoch += 1;
              void this.cleanupSession(
                nextState === 'error' || isExhausted || isBusy ? 'error' : 'disconnected',
                errCode,
                detailCode,
                {
                  releaseLocalStream: true,
                  clearTransient: true,
                },
              );
              return;
            }
            liveControlFleetRegistry.patchState({
              connectionState: nextState,
              connectionDetail: detail ?? profile.name,
              ...(nextState === 'connected' ? { lastError: null } : {}),
            });
            if (nextState === 'connected') {
              liveControlBrainBridge.notifyProviderReady();
            }
          },
          onMetrics: (metrics) => {
            if (!isCurrentEpoch()) return;
            liveControlFleetRegistry.patchState({ lastMetrics: metrics });
          },
          onAudioChunk: (pcmBase64, sampleRate) => {
            if (!isCurrentEpoch()) return;
            liveControlFleetRegistry.patchState({ assistantSpeaking: true });
            this.audioIo?.enqueuePlayback(pcmBase64, sampleRate, playbackEncoding);
          },
          onTranscript: (role, text, final) => {
            if (!isCurrentEpoch()) return;
            liveControlFleetRegistry.appendTranscript(role, text, final);
            const shouldClearError = role === 'assistant'
              && text.trim().length > 0
              && liveControlFleetRegistry.getState().lastError !== null;
            if (role === 'assistant' && final) {
              liveControlFleetRegistry.patchState({
                assistantSpeaking: false,
                ...(shouldClearError ? { lastError: null } : {}),
              });
              liveControlBrainBridge.notifyAudioIdle();
            } else if (shouldClearError) {
              liveControlFleetRegistry.patchState({ lastError: null });
            }
          },
          onToolCall: (call) => {
            if (!isCurrentEpoch()) return;
            const callStopEpoch = this.stopEpoch;
            const canReply = () => (
              isCurrentEpoch()
              && callStopEpoch === this.stopEpoch
            );
            const sendReply = (result: unknown) => {
              if (!canReply()) return Promise.resolve();
              return call.reply
                ? call.reply(result)
                : (this.provider === provider
                    ? provider.sendToolResult(call.id, result)
                    : Promise.resolve());
            };
            void this.executor.executeTool(call.name as LiveControlToolName, call.args)
              .then((result) => {
                if (!canReply()) return;
                if (
                  result
                  && typeof result === 'object'
                  && (result as { ok?: unknown }).ok === true
                  && liveControlFleetRegistry.getState().lastError !== null
                ) {
                  liveControlFleetRegistry.patchState({ lastError: null });
                }
                return sendReply(result);
              })
              .catch((err) => {
                if (!canReply()) return;
                return sendReply({
                  ok: false,
                  error: err instanceof Error ? err.message : 'tool_execution_failed',
                });
              });
          },
          onError: (err) => {
            if (!isCurrentEpoch()) return;
            if (isTransientModelToolParseError(err.message)) {
              console.warn('[live-control] transient model tool parse error:', err.message);
              return;
            }
            liveControlFleetRegistry.patchState({ lastError: err.message });
          },
        },
      });
    } catch (err) {
      if (!isCurrentEpoch()) return;
      const errMsg = err instanceof Error ? err.message : 'connection_failed';
      if (errMsg === LIVE_CONTROL_P2P_ERROR.PROVIDER_BUSY) {
        liveControlFleetRegistry.patchState({
          busyTakeoverPending: true,
          busyHostName: profile.hostDisplayName || profile.name,
        });
      }
      this.sessionEpoch += 1;
      await this.cleanupSession('error', errMsg, null, {
        releaseLocalStream: true,
        clearTransient: true,
        persistVoiceSummary: false,
      });
      return;
    }

    if (!isCurrentEpoch()) {
      await provider.disconnect().catch(() => {});
      audioIo.dispose();
      return;
    }

    liveControlBrainBridge.bindLiveSession({
      sessionEpoch: myEpoch,
      isProviderReady: () => (
        isCurrentEpoch()
        && this.provider === provider
        && (provider.isReady ? provider.isReady() : liveControlFleetRegistry.getState().connectionState === 'connected')
      ),
      isSpeaking: () => liveControlFleetRegistry.getState().assistantSpeaking,
      isPlaybackActive: () => this.audioIo?.isPlaybackActive(350) ?? false,
      injectSpokenEvent: async (text) => {
        if (!isCurrentEpoch() || this.provider !== provider) {
          return false;
        }
        if (provider.isReady && !provider.isReady()) {
          return false;
        }
        if (provider.sendSpokenEvent) {
          await provider.sendSpokenEvent(text);
          return true;
        }
        if (provider.sendText) {
          await provider.sendText(text);
          return true;
        }
        return false;
      },
    }, { preservePinnedChatState: isChatMode });

    if (!isChatMode) {
      this.sourceChangeUnsub = this.visionRouter.onSourceChange(() => {
        if (isCurrentEpoch() && this.provider === provider) {
          (provider as { invalidateVisionFrame?: () => void }).invalidateVisionFrame?.();
        }
      });
      this.frameUnsub = this.visionRouter.subscribeFrames((frame) => {
        if (isCurrentEpoch() && this.provider === provider) {
          void provider.sendVisionFrame(frame).catch(() => {});
        }
      });
      this.visionRouter.start();

      this.topologyUnsub = liveControlFleetRegistry.onTopologyChange((targets) => {
        if (!isCurrentEpoch()) return;
        const fp = targets.map((t) => `${t.id}:${t.online ? 1 : 0}:${t.selector}`).join('|');
        if (fp === this.lastTopologyFingerprint) return;
        this.lastTopologyFingerprint = fp;
        if (this.provider === provider && provider.sendText) {
          const list = targets.map((t) => `${t.selector} ${t.name} (${t.online ? 'online' : 'offline'})`).join(', ');
          void provider.sendText(`Machines updated: ${list || 'none'}`).catch(() => {});
        }
      });
    }

    if (typeof document !== 'undefined' || typeof window !== 'undefined') {
      const handleResume = () => {
        if (!isCurrentEpoch() || this.provider !== provider) return;
        void this.audioIo?.resume();
        provider.onResume?.();
      };
      const onVisibility = () => {
        if (typeof document !== 'undefined' && !document.hidden) handleResume();
      };
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onVisibility);
      }
      if (typeof window !== 'undefined') {
        window.addEventListener('online', handleResume);
      }
      this.resumeUnsub = () => {
        if (typeof document !== 'undefined') {
          document.removeEventListener('visibilitychange', onVisibility);
        }
        if (typeof window !== 'undefined') {
          window.removeEventListener('online', handleResume);
        }
      };
    }

    void audioIo.startCapture({
      sampleRate: captureSampleRate,
      encoding: captureEncoding,
      shouldSuppressCapture: () => {
        const cur = liveControlFleetRegistry.getState();
        if (cur.headphoneFullDuplex) return false;
        return cur.assistantSpeaking || (this.audioIo?.isPlaybackActive(350) ?? false);
      },
      onChunk: (pcmBase64, sampleRate) => {
        if (isCurrentEpoch() && this.provider === provider) {
          void provider.sendAudioChunk(pcmBase64, sampleRate).catch(() => {});
        }
      },
      onInputLevel: (level, capturing) => {
        if (isCurrentEpoch()) {
          liveControlFleetRegistry.setMicLevel(level, capturing);
        }
      },
      onError: (err) => {
        if (!isCurrentEpoch()) return;
        liveControlFleetRegistry.patchState({ lastFallbackReason: err.message });
      },
    });
  }

  toggleMute(): void {
    const next = !liveControlFleetRegistry.getState().muted;
    this.audioIo?.setMuted(next);
    if (next) {
      liveControlFleetRegistry.setMicLevel(0, false);
    }
    liveControlFleetRegistry.patchState({ muted: next });
  }

  toggleHeadphoneFullDuplex(): void {
    const next = !liveControlFleetRegistry.getState().headphoneFullDuplex;
    liveControlFleetRegistry.setHeadphoneFullDuplex(next);
  }

  private beginInterrupt(): Promise<void> {
    this.stopEpoch += 1;
    this.audioIo?.interrupt();
    liveControlFleetRegistry.patchState({ assistantSpeaking: false });
    liveControlBrainBridge.notifyAudioIdle();
    void this.provider?.interrupt?.().catch(() => {});
    return this.executor.stopActions().catch(() => {});
  }

  interruptSpeech(): void {
    void this.beginInterrupt();
  }

  async emergencyStop(): Promise<void> {
    await this.beginInterrupt();
  }

  async confirmFleetBroadcast(): Promise<void> {
    await this.executor.confirmPendingFleetAction();
  }

  rejectFleetBroadcast(): void {
    this.executor.rejectPendingFleetAction();
  }

  async disconnect(): Promise<void> {
    this.sessionEpoch += 1;
    this.stopEpoch += 1;
    await this.cleanupSession('idle', null, null, {
      releaseLocalStream: true,
      clearTransient: true,
    });
  }
}

export const liveControlSessionHub = new LiveControlSessionHub();

export function useLiveControlState(): LiveControlUiState {
  return useSyncExternalStore(
    liveControlFleetRegistry.subscribeState,
    () => liveControlFleetRegistry.getState(),
  );
}

export function useLiveTargetHighlight(hostKey: string): LiveTargetHighlightState {
  return useSyncExternalStore(
    (listener: () => void) => liveControlFleetRegistry.subscribeTargetHighlight(hostKey, listener),
    () => liveControlFleetRegistry.getTargetHighlightState(hostKey),
  );
}

export function useLiveControlTargets(): LiveControlTargetDescriptor[] {
  return useSyncExternalStore(
    liveControlFleetRegistry.subscribeTargets,
    () => liveControlFleetRegistry.getTargetsSnapshot(),
  );
}

export function useLiveControlMicLevel(): LiveMicLevelSnapshot {
  return useSyncExternalStore(
    liveControlFleetRegistry.subscribeMicLevel,
    liveControlFleetRegistry.getMicLevelSnapshot,
  );
}
