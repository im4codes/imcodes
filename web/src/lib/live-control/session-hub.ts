/**
 * Singleton Live Control session hub coordinating vision capture, audio I/O,
 * tool execution, pluggable provider lifecycle, and Preact leaf hooks.
 */
import { useSyncExternalStore } from 'preact/compat';
import {
  buildLiveControlToolSchemas,
  type LiveControlProvider,
  type LiveControlToolName,
  type LiveControlViewMode,
} from '@shared/live-control.js';
import { getLiveControlConfig, saveLiveControlConfig, type LiveControlConfigUpdate } from '../../api/live-control.js';
import {
  liveControlFleetRegistry,
  type LiveControlUiState,
  type LiveTargetHighlightState,
} from './fleet-registry.js';
import { VisionSourceRouter } from './vision-router.js';
import { LiveControlActionExecutor } from './control-executor.js';
import { LiveAudioIo } from './audio-io.js';
import { createLiveControlProvider } from './provider-registry.js';

export class LiveControlSessionHub {
  readonly visionRouter = new VisionSourceRouter();
  readonly executor: LiveControlActionExecutor;
  private audioIo: LiveAudioIo | null = null;
  private provider: LiveControlProvider | null = null;
  private frameUnsub: (() => void) | null = null;
  private topologyUnsub: (() => void) | null = null;
  private configLoaded = false;
  private lastTopologyFingerprint = '';

  constructor() {
    this.executor = new LiveControlActionExecutor({
      visionRouter: this.visionRouter,
      onPreempt: (target, hostKey) => {
        if (this.provider?.sendText) {
          void this.provider.sendText(
            `Human took manual control of ${target?.displayName ?? hostKey}. Stop sending actions to that machine immediately.`,
          ).catch(() => {});
        }
      },
    });
    liveControlFleetRegistry.registerResetHandler(() => {
      this.configLoaded = false;
      void this.disconnect();
    });
  }

  openDock(initialMode?: LiveControlViewMode, initialTargetId?: string): void {
    liveControlFleetRegistry.patchState({ open: true, lastError: null });
    void liveControlFleetRegistry.ensureLocalNodeStatus();
    void liveControlFleetRegistry.refreshControllableMachines();
    if (!this.configLoaded) {
      void this.loadConfig();
    }
    if (initialMode) {
      this.visionRouter.setViewMode(initialMode, initialTargetId);
    } else if (initialTargetId) {
      this.visionRouter.setViewMode('single', initialTargetId);
    }
  }

  closeDock(): void {
    void this.disconnect();
    liveControlFleetRegistry.patchState({ open: false, settingsOpen: false });
  }

  setSettingsOpen(open: boolean): void {
    liveControlFleetRegistry.patchState({ settingsOpen: open });
    if (open && !this.configLoaded) {
      void this.loadConfig();
    }
  }

  switchView(mode: LiveControlViewMode, targetId?: string): void {
    this.visionRouter.setViewMode(mode, targetId);
  }

  preemptTarget(hostKey: string): void {
    if (liveControlFleetRegistry.getState().connectionState !== 'connected') return;
    this.executor.preemptTarget(hostKey);
  }

  async loadConfig(): Promise<void> {
    try {
      const res = await getLiveControlConfig();
      if (res.ok) {
        this.configLoaded = true;
        liveControlFleetRegistry.patchState({
          activeProfileId: res.activeProfileId,
          profiles: res.profiles,
          lastError: null,
        });
      }
    } catch (err) {
      liveControlFleetRegistry.patchState({
        lastError: err instanceof Error ? err.message : 'config_load_failed',
      });
    }
  }

  async saveConfig(update: LiveControlConfigUpdate): Promise<{ ok: boolean; error?: string }> {
    try {
      const res = await saveLiveControlConfig(update);
      if (res.ok) {
        this.configLoaded = true;
        liveControlFleetRegistry.patchState({
          activeProfileId: res.activeProfileId,
          profiles: res.profiles,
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

  async connect(profileId?: string): Promise<void> {
    await this.disconnect();
    const state = liveControlFleetRegistry.getState();
    const chosenId = profileId ?? state.activeProfileId ?? state.profiles[0]?.id ?? null;
    const profile = state.profiles.find((p) => p.id === chosenId) ?? null;
    if (!profile) {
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

    liveControlFleetRegistry.patchState({
      activeProfileId: profile.id,
      connectionState: 'connecting',
      connectionDetail: profile.name,
      lastError: null,
      lastFallbackReason: null,
    });

    const playbackEncoding = profile.provider === 'minicpm-o' ? 'float32le' : 'int16le';
    const captureEncoding = profile.provider === 'minicpm-o' ? 'float32le' : 'int16le';

    try {
      await provider.connect({
        config: profile,
        apiKey: liveControlFleetRegistry.getEphemeralApiKey(profile.id),
        visionSource: this.visionRouter,
        executor: this.executor,
        tools: buildLiveControlToolSchemas(),
        events: {
          onStateChange: (nextState, detail) => {
            if (detail === 'interrupted') {
              this.audioIo?.interrupt();
              liveControlFleetRegistry.patchState({ assistantSpeaking: false });
              return;
            }
            liveControlFleetRegistry.patchState({
              connectionState: nextState,
              connectionDetail: detail ?? profile.name,
              ...(nextState === 'disconnected' || nextState === 'error'
                ? { assistantSpeaking: false }
                : {}),
            });
          },
          onAudioChunk: (pcmBase64, sampleRate) => {
            liveControlFleetRegistry.patchState({ assistantSpeaking: true });
            this.audioIo?.enqueuePlayback(pcmBase64, sampleRate, playbackEncoding);
          },
          onTranscript: (role, text, final) => {
            liveControlFleetRegistry.appendTranscript(role, text, final);
            if (role === 'assistant' && final) {
              liveControlFleetRegistry.patchState({ assistantSpeaking: false });
            }
          },
          onToolCall: (call) => {
            void this.executor.executeTool(call.name as LiveControlToolName, call.args)
              .then((result) => provider.sendToolResult(call.id, result))
              .catch((err) => provider.sendToolResult(call.id, {
                ok: false,
                error: err instanceof Error ? err.message : 'tool_execution_failed',
              }));
          },
          onError: (err) => {
            liveControlFleetRegistry.patchState({ lastError: err.message });
          },
        },
      });
    } catch (err) {
      await this.disconnect();
      liveControlFleetRegistry.patchState({
        connectionState: 'error',
        lastError: err instanceof Error ? err.message : 'connection_failed',
      });
      return;
    }

    // Stream 1fps frames from the active view source.
    this.frameUnsub = this.visionRouter.subscribeFrames((frame) => {
      if (this.provider === provider) {
        void provider.sendVisionFrame(frame).catch(() => {});
      }
    });
    this.visionRouter.start();

    // Notify model when machine topology changes.
    this.topologyUnsub = liveControlFleetRegistry.onTopologyChange((targets) => {
      const fp = targets.map((t) => `${t.id}:${t.online ? 1 : 0}:${t.selector}`).join('|');
      if (fp === this.lastTopologyFingerprint) return;
      this.lastTopologyFingerprint = fp;
      if (this.provider === provider && provider.sendText) {
        const list = targets.map((t) => `${t.selector} ${t.name} (${t.online ? 'online' : 'offline'})`).join(', ');
        void provider.sendText(`Machines updated: ${list || 'none'}`).catch(() => {});
      }
    });

    // Start microphone capture (non-fatal if denied; user can still use vision/tools).
    void audioIo.startCapture({
      encoding: captureEncoding,
      onChunk: (pcmBase64, sampleRate) => {
        if (this.provider === provider) {
          void provider.sendAudioChunk(pcmBase64, sampleRate).catch(() => {});
        }
      },
      onError: (err) => {
        liveControlFleetRegistry.patchState({ lastFallbackReason: err.message });
      },
    });
  }

  toggleMute(): void {
    const next = !liveControlFleetRegistry.getState().muted;
    this.audioIo?.setMuted(next);
    liveControlFleetRegistry.patchState({ muted: next });
  }

  interruptSpeech(): void {
    this.audioIo?.interrupt();
    liveControlFleetRegistry.patchState({ assistantSpeaking: false });
    void this.provider?.interrupt?.().catch(() => {});
  }

  async emergencyStop(): Promise<void> {
    this.interruptSpeech();
    await this.executor.stopActions();
  }

  async confirmFleetBroadcast(): Promise<void> {
    await this.executor.confirmPendingFleetAction();
  }

  rejectFleetBroadcast(): void {
    this.executor.rejectPendingFleetAction();
  }

  async disconnect(): Promise<void> {
    if (this.frameUnsub) {
      this.frameUnsub();
      this.frameUnsub = null;
    }
    if (this.topologyUnsub) {
      this.topologyUnsub();
      this.topologyUnsub = null;
    }
    this.lastTopologyFingerprint = '';
    this.visionRouter.stop();
    if (this.audioIo) {
      this.audioIo.dispose();
      this.audioIo = null;
    }
    const provider = this.provider;
    this.provider = null;
    if (provider) {
      await provider.disconnect().catch(() => {});
    }
    liveControlFleetRegistry.clearAllHighlights();
    liveControlFleetRegistry.patchState({
      connectionState: 'idle',
      connectionDetail: null,
      assistantSpeaking: false,
      pendingFleetConfirmation: null,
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

export function useLiveControlTargets() {
  return useSyncExternalStore(
    liveControlFleetRegistry.subscribeTargets,
    () => liveControlFleetRegistry.getState().targetCount,
  );
}
