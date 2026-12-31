import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BRAIN_SUMMARY_MAX_CHARS,
  LiveControlBrainBridge,
  truncateBrainSummary,
} from '../src/lib/live-control/brain-bridge.js';

describe('LiveControlBrainBridge', () => {
  let bridge: LiveControlBrainBridge;
  let sendMessage: ReturnType<typeof vi.fn>;
  let stopSession: ReturnType<typeof vi.fn>;
  let injectSpokenEvent: ReturnType<typeof vi.fn>;
  let speaking: boolean;
  let playbackActive: boolean;

  beforeEach(() => {
    vi.useFakeTimers();
    bridge = new LiveControlBrainBridge();
    sendMessage = vi.fn(() => true);
    stopSession = vi.fn(() => true);
    injectSpokenEvent = vi.fn(async () => {});
    speaking = false;
    playbackActive = false;

    bridge.registerHost({
      getSessions: () => [
        { name: 'deck_app_brain', project: 'app', state: 'idle', isSub: false, label: 'Brain' },
        { name: 'deck_sub_worker1', project: 'app', state: 'running', isSub: true, label: 'W1' },
        { name: 'deck_other_brain', project: 'other', state: 'running', isSub: false, label: 'Other' },
      ],
      getActiveSessionName: () => 'deck_app_brain',
      getCurrentServerId: () => 'srv-1',
      sendMessage: sendMessage as never,
      stopSession: stopSession as never,
    });

    bridge.bindLiveSession({
      sessionEpoch: 1,
      isSpeaking: () => speaking,
      isPlaybackActive: () => playbackActive,
      injectSpokenEvent: injectSpokenEvent as never,
    });
  });

  afterEach(() => {
    bridge.unbindLiveSession();
    vi.useRealTimers();
  });

  it('dispatches asynchronously, tracks whitelist strictly, ignores unrelated sessions, and stops whitelisted tasks', () => {
    const dispatched = bridge.dispatchToBrain({ instruction: 'Run unit tests on auth module' });
    expect(dispatched).toMatchObject({ ok: true, sessionName: 'deck_app_brain', status: 'dispatched' });
    expect(sendMessage).toHaveBeenCalledWith('deck_app_brain', 'Run unit tests on auth module');

    const taskRef = String(dispatched.taskRef);
    expect(bridge.queryTaskStatus({ task_ref: taskRef })).toMatchObject({ ok: true, status: 'dispatched' });
    expect(bridge.queryTaskStatus({ session_name: 'deck_other_brain' })).toEqual({ ok: false, error: 'task_not_tracked' });
    expect(bridge.stopTask({ session_name: 'deck_other_brain' })).toEqual({ ok: false, error: 'task_not_tracked' });

    // Unrelated session terminal event MUST be ignored completely.
    bridge.ingestTimelineEvent({ type: 'session.state', sessionId: 'deck_other_brain', payload: { state: 'idle', text: 'secret other output' } }, 'srv-1');
    vi.advanceTimersByTime(1_000);
    expect(injectSpokenEvent).not.toHaveBeenCalled();

    // Stop tracked task succeeds.
    expect(bridge.stopTask({ task_ref: taskRef })).toMatchObject({ ok: true, status: 'stopped' });
    expect(stopSession).toHaveBeenCalledWith('deck_app_brain', false);
  });

  it('truncates terminal summaries to <= 150 chars and waits for speaker idle gap before injecting', async () => {
    const dispatched = bridge.dispatchToBrain({ project: 'app', instruction: 'Summarize report' });
    const taskRef = String(dispatched.taskRef);

    const longText = 'A'.repeat(260);
    speaking = true;
    playbackActive = true;
    bridge.ingestTimelineEvent({ type: 'assistant.text', sessionId: 'deck_app_brain', payload: { text: longText } }, 'srv-1');
    bridge.ingestTimelineEvent({ type: 'session.state', sessionId: 'deck_app_brain', payload: { state: 'idle' } }, 'srv-1');

    // While AI is speaking or playing audio tail, MUST stay queued.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(injectSpokenEvent).not.toHaveBeenCalled();

    // Once speaking and playback stop, summary injects promptly and is <= 150 chars.
    speaking = false;
    playbackActive = false;
    bridge.notifyAudioIdle();
    await vi.advanceTimersByTimeAsync(300);
    expect(injectSpokenEvent).toHaveBeenCalledTimes(1);
    const spoken = String(injectSpokenEvent.mock.calls[0]![0]);
    expect(Array.from(spoken).length).toBeLessThanOrEqual(BRAIN_SUMMARY_MAX_CHARS);
    expect(spoken).toContain('deck_app_brain');

    const status = bridge.queryTaskStatus({ task_ref: taskRef }) as { summary: string; status: string };
    expect(status.status).toBe('completed');
    expect(Array.from(status.summary).length).toBeLessThanOrEqual(BRAIN_SUMMARY_MAX_CHARS);
    expect(truncateBrainSummary('x'.repeat(200))).toHaveLength(150);
  });

  it('clears whitelist and cancels queued spoken reports on disconnect', async () => {
    const dispatched = bridge.dispatchToBrain({ instruction: 'Long task' });
    speaking = true;
    bridge.ingestSessionEvent({ type: 'idle', sessionName: 'deck_app_brain', serverId: 'srv-1', text: 'Done!' });

    bridge.unbindLiveSession();
    speaking = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(injectSpokenEvent).not.toHaveBeenCalled();
    expect(bridge.hasTrackedSessions()).toBe(false);
    expect(bridge.queryTaskStatus({ task_ref: dispatched.taskRef })).toEqual({ ok: false, error: 'live_session_inactive' });
  });
});
