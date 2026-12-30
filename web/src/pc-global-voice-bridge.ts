import type {
  GlobalVoiceDictationAck,
  GlobalVoiceDictationCommand,
  GlobalVoiceDictationEvent,
  GlobalVoiceEnginePreference,
} from '@shared/pc-voice-global.js';
import type { PcAppBridge } from './native-platform.js';
import {
  getRemoteVoiceState,
  subscribeRemoteVoiceState,
} from './remote-voice-client.js';
import { getLocalPcAppRemoteDeviceId } from './remote-voice-provider.js';
import { resolveRemoteVoiceEngineOptions } from './voice-engine-options.js';
import { subscribePcPrimaryAccountSynced } from './multi-relay.js';
import * as VoiceInput from './components/VoiceInput.js';

export interface PcGlobalVoiceBridgeDeps {
  voiceBridge: NonNullable<PcAppBridge['voice']>;
  isAuthenticated: () => boolean;
  getProjectKey?: () => string | undefined;
}

interface ActiveGlobalSession {
  sessionId: string;
  stopping: boolean;
  pendingStopAbort: boolean | null;
  ended: boolean;
  startSettled: boolean;
  listeningStarted: boolean;
  stopIssued: boolean;
  stopPromise: Promise<void> | null;
  stopAcked: boolean;
}

function resolveEnginePreference(isAuthenticated: () => boolean): GlobalVoiceEnginePreference {
  if (!isAuthenticated()) {
    return { mode: 'local' };
  }
  const state = getRemoteVoiceState();
  const localPcDeviceId = getLocalPcAppRemoteDeviceId();
  const { activeRemotePrimaryId } = resolveRemoteVoiceEngineOptions(state, localPcDeviceId);
  return activeRemotePrimaryId
    ? { mode: 'remote', providerId: activeRemotePrimaryId }
    : { mode: 'local' };
}

function samePreference(a: GlobalVoiceEnginePreference | null, b: GlobalVoiceEnginePreference): boolean {
  if (!a || a.mode !== b.mode) return false;
  if (a.mode === 'remote' && b.mode === 'remote') {
    return a.providerId === b.providerId;
  }
  return true;
}

function isVoiceBusy(): boolean {
  if (typeof VoiceInput.hasActiveVoiceSession === 'function') {
    return VoiceInput.hasActiveVoiceSession();
  }
  return VoiceInput.isListening();
}

/**
 * Renderer-side bridge connecting Electron's global voice hotkey to the main
 * window's unified `VoiceInput` engine (`官方`/remote providers with selected
 * mic, hotwords, and audio-preserving fallback to local resident MLX).
 *
 * Uses a two-phase handshake:
 * 1. Immediately ack `start` once the renderer accepts ownership (before awaiting
 *    async route/connect/fallback inside `VoiceInput.startListening`), so slow
 *    remote startup never triggers a premature timeout or spawns a second local mic.
 * 2. Stream engine lifecycle (`loading` / `start` / `level` / `result` / `error` / `end`)
 *    over `globalDictationEvent`.
 */
export function mountPcGlobalVoiceBridge(deps: PcGlobalVoiceBridgeDeps): () => void {
  const { voiceBridge, isAuthenticated, getProjectKey } = deps;
  if (
    !voiceBridge.setEnginePreference
    || !voiceBridge.subscribeGlobalDictationCommand
    || !voiceBridge.sendGlobalDictationEvent
    || !voiceBridge.ackGlobalDictation
  ) {
    return () => {};
  }

  let disposed = false;
  let lastSentPref: GlobalVoiceEnginePreference | null = null;
  let activeSession: ActiveGlobalSession | null = null;
  let startRequestSeq = 0;
  const abortedSessionIds = new Set<string>();
  const rememberAbortedSession = (sessionId: string): void => {
    abortedSessionIds.add(sessionId);
    if (abortedSessionIds.size > 64) {
      const oldest = abortedSessionIds.values().next().value;
      if (oldest !== undefined) abortedSessionIds.delete(oldest);
    }
  };

  const pushPreference = (force = false): void => {
    if (disposed) return;
    const next = resolveEnginePreference(isAuthenticated);
    if (!force && samePreference(lastSentPref, next)) return;
    lastSentPref = next;
    void voiceBridge.setEnginePreference?.(next);
  };

  const emitEvent = (sessionId: string, event: GlobalVoiceDictationEvent): void => {
    if (disposed) return;
    void voiceBridge.sendGlobalDictationEvent?.({ sessionId, event });
  };

  const ackCommand = (ack: GlobalVoiceDictationAck): void => {
    if (disposed) return;
    void voiceBridge.ackGlobalDictation?.(ack);
  };

  const clearIfActive = (session: ActiveGlobalSession): void => {
    session.ended = true;
    if (activeSession?.sessionId === session.sessionId) {
      activeSession = null;
    }
  };

  const ackStopOnce = (session: ActiveGlobalSession): void => {
    if (session.stopAcked) return;
    session.stopAcked = true;
    ackCommand({ sessionId: session.sessionId, action: 'stop', ok: true });
  };

  const stopSessionCapture = (session: ActiveGlobalSession, abort: boolean): Promise<void> => {
    if (session.stopPromise) {
      return session.stopPromise;
    }
    session.stopIssued = true;
    session.stopping = true;
    const promise = (async () => {
      try {
        await VoiceInput.stopListening({ abort });
      } catch {
        // ignore stop errors when draining or aborting
      } finally {
        if (!abort && !disposed && activeSession?.sessionId === session.sessionId && !session.ended) {
          emitEvent(session.sessionId, { type: 'end' });
        }
        clearIfActive(session);
        ackStopOnce(session);
      }
    })();
    session.stopPromise = promise;
    return promise;
  };

  const handleStart = async (cmd: Extract<GlobalVoiceDictationCommand, { action: 'start' }>): Promise<void> => {
    const myStartSeq = ++startRequestSeq;
    const sessionId = typeof cmd.sessionId === 'string' ? cmd.sessionId.trim() : '';
    if (!sessionId) {
      ackCommand({ sessionId: '', action: 'start', ok: false, fallbackLocal: true, error: 'invalid_session' });
      return;
    }
    if (abortedSessionIds.delete(sessionId)) {
      ackCommand({ sessionId, action: 'start', ok: false, error: 'aborted' });
      return;
    }
    if (!isAuthenticated()) {
      ackCommand({ sessionId, action: 'start', ok: false, fallbackLocal: true, error: 'unauthenticated' });
      return;
    }
    const pref = resolveEnginePreference(isAuthenticated);
    if (pref.mode !== 'remote') {
      pushPreference(true);
      ackCommand({ sessionId, action: 'start', ok: false, fallbackLocal: true, error: 'local_engine_selected' });
      return;
    }
    // Never hijack an active, starting, handing-off, or draining in-app recording.
    if (isVoiceBusy() && !activeSession) {
      ackCommand({ sessionId, action: 'start', ok: false, error: 'in_app_voice_active' });
      return;
    }
    if (activeSession && activeSession.sessionId !== sessionId) {
      const prev = activeSession;
      await stopSessionCapture(prev, true);
      // Re-validate cancellation, superseding start, unmount, auth, engine, and busy state after awaiting teardown.
      if (disposed) return;
      if (myStartSeq !== startRequestSeq) {
        abortedSessionIds.delete(sessionId);
        return;
      }
      if (abortedSessionIds.delete(sessionId)) {
        ackCommand({ sessionId, action: 'start', ok: false, error: 'aborted' });
        return;
      }
      if (!isAuthenticated()) {
        ackCommand({ sessionId, action: 'start', ok: false, fallbackLocal: true, error: 'unauthenticated' });
        return;
      }
      const nextPref = resolveEnginePreference(isAuthenticated);
      if (nextPref.mode !== 'remote') {
        pushPreference(true);
        ackCommand({ sessionId, action: 'start', ok: false, fallbackLocal: true, error: 'local_engine_selected' });
        return;
      }
      if (isVoiceBusy() && !activeSession) {
        ackCommand({ sessionId, action: 'start', ok: false, error: 'in_app_voice_active' });
        return;
      }
    }

    const session: ActiveGlobalSession = {
      sessionId,
      stopping: false,
      pendingStopAbort: null,
      ended: false,
      startSettled: false,
      listeningStarted: false,
      stopIssued: false,
      stopPromise: null,
      stopAcked: false,
    };
    activeSession = session;

    // Phase 1: acknowledge session acceptance immediately before awaiting engine readiness.
    ackCommand({ sessionId, action: 'start', ok: true });

    let rejectedBusy = false;
    let started = false;
    try {
      started = await VoiceInput.startListening(
        (text, isFinal) => {
          if (activeSession?.sessionId !== sessionId || session.ended) return;
          emitEvent(sessionId, { type: 'result', text, isFinal });
        },
        (listening) => {
          if (activeSession?.sessionId !== sessionId || session.ended) return;
          if (listening) {
            session.listeningStarted = true;
            if (session.pendingStopAbort !== null && !session.stopIssued) {
              void stopSessionCapture(session, session.pendingStopAbort);
              return;
            }
            emitEvent(sessionId, { type: 'start' });
          } else if (!session.stopping) {
            clearIfActive(session);
            emitEvent(sessionId, { type: 'end' });
          }
        },
        (message) => {
          if (activeSession?.sessionId !== sessionId || session.ended) return;
          const code = VoiceInput.isVoicePermissionErrorText(message)
            ? 'permission_denied'
            : 'recognition_error';
          emitEvent(sessionId, { type: 'error', code, message });
          clearIfActive(session);
        },
        {
          ...(getProjectKey?.() ? { projectKey: getProjectKey() } : {}),
          rejectIfBusy: true,
          onBusy: () => {
            rejectedBusy = true;
          },
          onLevel: (value) => {
            if (activeSession?.sessionId !== sessionId || session.ended) return;
            emitEvent(sessionId, { type: 'level', value });
          },
          onModelLoading: (loading, variant) => {
            if (activeSession?.sessionId !== sessionId || session.ended || !loading) return;
            emitEvent(sessionId, {
              type: 'loading',
              ...(variant ? { variant } : {}),
            });
          },
        },
      );
    } catch (err) {
      session.startSettled = true;
      const message = err instanceof Error ? err.message : String(err);
      if (session.pendingStopAbort !== null) {
        if (session.stopPromise) {
          await session.stopPromise;
        } else {
          clearIfActive(session);
          ackStopOnce(session);
        }
        return;
      }
      if (activeSession?.sessionId === sessionId && !session.ended) {
        emitEvent(sessionId, { type: 'error', code: 'start_failed', message });
        clearIfActive(session);
      }
      return;
    }

    session.startSettled = true;

    if (disposed || session.pendingStopAbort !== null) {
      const abort = disposed ? true : Boolean(session.pendingStopAbort);
      if (session.stopPromise) {
        await session.stopPromise;
        return;
      }
      if (started || session.listeningStarted) {
        await stopSessionCapture(session, abort);
        return;
      }
      if (!abort && !disposed && activeSession?.sessionId === sessionId && !session.ended) {
        emitEvent(sessionId, { type: 'end' });
      }
      clearIfActive(session);
      ackStopOnce(session);
      return;
    }

    if (rejectedBusy) {
      if (activeSession?.sessionId === sessionId && !session.ended) {
        emitEvent(sessionId, { type: 'error', code: 'in_app_voice_active' });
        clearIfActive(session);
      }
      return;
    }

    if (!started) {
      const errMsg = VoiceInput.getLastError() ?? 'start_failed';
      if (activeSession?.sessionId === sessionId && !session.ended) {
        emitEvent(sessionId, { type: 'error', code: 'start_failed', message: errMsg });
        clearIfActive(session);
      }
    }
  };

  const handleStop = async (cmd: Extract<GlobalVoiceDictationCommand, { action: 'stop' }>): Promise<void> => {
    const sessionId = typeof cmd.sessionId === 'string' ? cmd.sessionId.trim() : '';
    const session = activeSession;
    if (!session || session.sessionId !== sessionId) {
      if (sessionId) rememberAbortedSession(sessionId);
      ackCommand({ sessionId, action: 'stop', ok: true });
      return;
    }
    const abort = cmd.abort === true;
    session.stopping = true;
    session.pendingStopAbort = abort;
    // Immediately abort an in-flight start so cancellation never leaves capture running.
    if (abort || session.startSettled || session.listeningStarted) {
      await stopSessionCapture(session, abort);
    }
  };

  pushPreference(true);
  const unsubscribeRemoteState = subscribeRemoteVoiceState(() => {
    pushPreference(false);
  });
  const unsubscribePrimaryAccountSynced = subscribePcPrimaryAccountSynced((userId) => {
    if (disposed || !userId || !isAuthenticated()) return;
    pushPreference(true);
  });
  const unsubscribeCommands = voiceBridge.subscribeGlobalDictationCommand((cmd) => {
    if (disposed || !cmd || typeof cmd !== 'object') return;
    if (cmd.action === 'start') {
      void handleStart(cmd);
    } else if (cmd.action === 'stop') {
      void handleStop(cmd);
    }
  });

  const handleBeforeUnload = (): void => {
    startRequestSeq += 1;
    if (activeSession) {
      activeSession.stopping = true;
      activeSession.ended = true;
      activeSession = null;
      void VoiceInput.stopListening({ abort: true }).catch(() => {});
    }
    void voiceBridge.setEnginePreference?.({ mode: 'local' });
  };
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('beforeunload', handleBeforeUnload);
  }

  return () => {
    disposed = true;
    startRequestSeq += 1;
    unsubscribeRemoteState();
    unsubscribePrimaryAccountSynced();
    unsubscribeCommands();
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('beforeunload', handleBeforeUnload);
    }
    if (activeSession) {
      activeSession.stopping = true;
      activeSession.ended = true;
      activeSession = null;
      void VoiceInput.stopListening({ abort: true }).catch(() => {});
    }
    void voiceBridge.setEnginePreference?.({ mode: 'local' });
  };
}
