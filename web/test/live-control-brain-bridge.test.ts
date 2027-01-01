import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BRAIN_RECENT_COMPLETION_COOLDOWN_MS,
  BRAIN_SUMMARY_MAX_CHARS,
  BRAIN_TERMINAL_NO_REDISPATCH_SUFFIX,
  LiveControlBrainBridge,
  formatTerminalSpokenReport,
  resolveBrainStopStrategy,
  truncateBrainSummary,
  type BrainTargetScope,
} from '../src/lib/live-control/brain-bridge.js';

describe('LiveControlBrainBridge', () => {
  let bridge: LiveControlBrainBridge;
  let sendMessage: ReturnType<typeof vi.fn>;
  let stopSession: ReturnType<typeof vi.fn>;
  let injectSpokenEvent: ReturnType<typeof vi.fn>;
  let speaking: boolean;
  let playbackActive: boolean;
  let providerReady: boolean;
  let currentScope: BrainTargetScope | null;

  beforeEach(() => {
    vi.useFakeTimers();
    bridge = new LiveControlBrainBridge();
    sendMessage = vi.fn(() => true);
    stopSession = vi.fn(() => ({ ok: true }));
    injectSpokenEvent = vi.fn(async () => true);
    speaking = false;
    playbackActive = false;
    providerReady = true;
    currentScope = {
      accountScope: 'acct-a',
      serverId: 'srv-1',
      externalRelayOrigin: null,
      accountUserId: 'user-a',
    };

    bridge.registerHost({
      getCurrentScope: () => currentScope,
      getSessions: () => [
        { name: 'deck_app_brain', project: 'app', state: 'idle', isSub: false, label: 'Brain', runtimeType: 'transport', agentType: 'agy-sdk' },
        { name: 'deck_proc_brain', project: 'proc', state: 'running', isSub: false, label: 'Proc', runtimeType: 'process', agentType: 'codex' },
        { name: 'deck_sub_worker1', project: 'app', state: 'running', isSub: true, label: 'W1', runtimeType: 'transport', agentType: 'codex-sdk' },
        { name: 'deck_other_brain', project: 'other', state: 'running', isSub: false, label: 'Other', runtimeType: 'transport', agentType: 'claude-code-sdk' },
      ],
      getActiveSessionName: () => 'deck_app_brain',
      getCurrentServerId: () => currentScope?.serverId ?? null,
      sendMessage: sendMessage as never,
      stopSession: stopSession as never,
    });

    bridge.bindLiveSession({
      sessionEpoch: 1,
      isProviderReady: () => providerReady,
      isSpeaking: () => speaking,
      isPlaybackActive: () => playbackActive,
      injectSpokenEvent: injectSpokenEvent as never,
    });
  });

  afterEach(() => {
    bridge.unbindLiveSession();
    vi.useRealTimers();
  });

  it('dispatches asynchronously, tracks composite scope whitelist, blocks cross-server/wrong-project collisions, and pins stop to original scope', () => {
    // Reject wrong project & wrong server_id upfront.
    expect(bridge.dispatchToBrain({ session_name: 'deck_app_brain', project: 'wrong-proj', instruction: 'hi' })).toEqual({
      ok: false,
      error: 'target_project_mismatch',
    });
    expect(bridge.dispatchToBrain({ server_id: 'srv-2', instruction: 'hi' })).toEqual({
      ok: false,
      error: 'server_scope_mismatch',
    });

    const dispatched = bridge.dispatchToBrain({ instruction: 'Run unit tests on auth module' });
    expect(dispatched).toMatchObject({ ok: true, sessionName: 'deck_app_brain', serverId: 'srv-1', status: 'dispatched' });
    expect(sendMessage).toHaveBeenCalledWith('deck_app_brain', 'Run unit tests on auth module', currentScope);

    const taskRef = String(dispatched.taskRef);
    expect(bridge.queryTaskStatus({ task_ref: taskRef })).toMatchObject({ ok: true, status: 'dispatched' });

    // Switch active server to srv-2 with a SAME-NAME session deck_app_brain!
    currentScope = { accountScope: 'acct-a', serverId: 'srv-2', externalRelayOrigin: null, accountUserId: 'user-a' };

    // Events from srv-2 MUST be ignored completely.
    bridge.ingestTimelineEvent(
      { type: 'session.state', sessionId: 'deck_app_brain', payload: { state: 'idle', text: 'srv-2 fake done' } },
      { accountScope: 'acct-a', serverId: 'srv-2', externalRelayOrigin: null, accountUserId: 'user-a' },
    );
    vi.advanceTimersByTime(1_000);
    expect(injectSpokenEvent).not.toHaveBeenCalled();

    // Unscoped session_name lookup on srv-2 MUST NOT match srv-1's task.
    expect(bridge.queryTaskStatus({ session_name: 'deck_app_brain' })).toEqual({ ok: false, error: 'task_not_tracked' });
    expect(bridge.stopTask({ session_name: 'deck_app_brain' })).toEqual({ ok: false, error: 'task_not_tracked' });

    // Explicit task_ref stop MUST pass the ORIGINAL srv-1 scope to stopSession (not srv-2!).
    expect(bridge.stopTask({ task_ref: taskRef })).toMatchObject({ ok: true, serverId: 'srv-1', status: 'stopped' });
    expect(stopSession).toHaveBeenCalledWith(
      'deck_app_brain',
      false,
      expect.objectContaining({ serverId: 'srv-1', accountScope: 'acct-a' }),
      expect.objectContaining({ sessionName: 'deck_app_brain', runtimeType: 'transport' }),
    );
  });

  it('prevents same-session overwrite, preserves error status across trailing idle, keeps finished tasks read-only, and refuses stopping finished tasks', async () => {
    const first = bridge.dispatchToBrain({ session_name: 'deck_proc_brain', instruction: 'Task 1' });
    const ref1 = String(first.taskRef);
    expect(first.ok).toBe(true);

    // Second dispatch while first is active MUST be rejected instead of overwriting.
    const dup = bridge.dispatchToBrain({ session_name: 'deck_proc_brain', instruction: 'Task 2' });
    expect(dup).toEqual({ ok: false, error: 'session_task_in_flight', activeTaskRef: ref1, sessionName: 'deck_proc_brain' });

    // Error terminal event followed by trailing idle MUST keep status='error' and announce once.
    bridge.ingestSessionEvent({ type: 'error', sessionName: 'deck_proc_brain', serverId: 'srv-1', accountUserId: 'user-a', accountScope: 'acct-a', error: 'Boom' });
    bridge.ingestSessionEvent({ type: 'idle', sessionName: 'deck_proc_brain', serverId: 'srv-1', accountUserId: 'user-a', accountScope: 'acct-a', text: 'Idle after boom' });
    await vi.advanceTimersByTimeAsync(500);
    expect(injectSpokenEvent).toHaveBeenCalledTimes(1);
    expect(bridge.queryTaskStatus({ task_ref: ref1 })).toMatchObject({ ok: true, status: 'error', summary: 'Boom' });

    // Stopping finished task MUST fail cleanly without calling host.stopSession.
    stopSession.mockClear();
    expect(bridge.stopTask({ task_ref: ref1 })).toEqual({ ok: false, error: 'task_already_finished', taskRef: ref1, status: 'error' });
    expect(stopSession).not.toHaveBeenCalled();

    // New dispatch after terminal state is allowed AND preserves ref1 read-only history.
    const second = bridge.dispatchToBrain({ session_name: 'deck_proc_brain', instruction: 'Task 2' });
    expect(second.ok).toBe(true);
    expect(second.taskRef).not.toBe(ref1);
    expect(bridge.queryTaskStatus({ task_ref: ref1 })).toMatchObject({ ok: true, status: 'error' });
    expect(bridge.queryTaskStatus({ task_ref: second.taskRef })).toMatchObject({ ok: true, status: 'dispatched' });

    // Failing host stop (e.g. bound WS unavailable) MUST NOT falsely report stopped.
    stopSession.mockReturnValueOnce({ ok: false, error: 'bound_ws_unavailable' });
    expect(bridge.stopTask({ task_ref: second.taskRef })).toEqual({ ok: false, error: 'bound_ws_unavailable' });
    expect(bridge.queryTaskStatus({ task_ref: second.taskRef })).toMatchObject({ ok: true, status: 'dispatched' });

    // Strategy check for process vs transport sessions.
    expect(resolveBrainStopStrategy({ sessionName: 'deck_proc_brain', isSub: false, project: 'proc', runtimeType: 'process', agentType: 'codex' }))
      .toEqual({ kind: 'process', interruptKey: '\x03' });
    expect(resolveBrainStopStrategy({ sessionName: 'deck_cc_brain', isSub: false, project: 'cc', runtimeType: 'process', agentType: 'claude-code' }))
      .toEqual({ kind: 'process', interruptKey: '\x1b' });
    expect(resolveBrainStopStrategy({ sessionName: 'deck_sdk_brain', isSub: false, project: 'sdk', runtimeType: null, agentType: 'agy-sdk' }))
      .toEqual({ kind: 'transport', interruptKey: '\x1b' });
  });

  it('keeps terminal reports queued across rolling handshake window and retries failed writes without dropping', async () => {
    const dispatched = bridge.dispatchToBrain({ project: 'app', instruction: 'Summarize report' });
    const taskRef = String(dispatched.taskRef);

    // Simulate rolling reconnect handshake (WS not ready yet).
    providerReady = false;
    const longText = 'A'.repeat(260);
    bridge.ingestTimelineEvent(
      { type: 'assistant.text', sessionId: 'deck_app_brain', payload: { text: longText } },
      { accountScope: 'acct-a', serverId: 'srv-1', externalRelayOrigin: null, accountUserId: 'user-a' },
    );
    bridge.ingestTimelineEvent(
      { type: 'session.state', sessionId: 'deck_app_brain', payload: { state: 'idle' } },
      { accountScope: 'acct-a', serverId: 'srv-1', externalRelayOrigin: null, accountUserId: 'user-a' },
    );

    await vi.advanceTimersByTimeAsync(1_000);
    expect(injectSpokenEvent).not.toHaveBeenCalled();

    // First ready write returns false (not written) -> item stays queued and retries!
    providerReady = true;
    injectSpokenEvent.mockResolvedValueOnce(false);
    bridge.notifyProviderReady();
    await vi.advanceTimersByTimeAsync(10);
    expect(injectSpokenEvent).toHaveBeenCalledTimes(1);

    // Next retry succeeds -> dequeues and speaks exactly once!
    injectSpokenEvent.mockResolvedValueOnce(true);
    await vi.advanceTimersByTimeAsync(300);
    expect(injectSpokenEvent).toHaveBeenCalledTimes(2);
    const spoken = String(injectSpokenEvent.mock.calls[1]![0]);
    expect(Array.from(spoken).length).toBeLessThanOrEqual(BRAIN_SUMMARY_MAX_CHARS);
    expect(truncateBrainSummary('x'.repeat(200))).toHaveLength(150);

    // No further duplicate sends.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(injectSpokenEvent).toHaveBeenCalledTimes(2);
    expect(bridge.queryTaskStatus({ task_ref: taskRef })).toMatchObject({ ok: true, status: 'completed' });
  });

  it('clears whitelist and cancels queued spoken reports on disconnect', async () => {
    const dispatched = bridge.dispatchToBrain({ instruction: 'Long task' });
    speaking = true;
    bridge.ingestSessionEvent({ type: 'idle', sessionName: 'deck_app_brain', serverId: 'srv-1', accountUserId: 'user-a', accountScope: 'acct-a', text: 'Done!' });

    bridge.unbindLiveSession();
    speaking = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(injectSpokenEvent).not.toHaveBeenCalled();
    expect(bridge.hasTrackedSessions()).toBe(false);
    expect(bridge.queryTaskStatus({ task_ref: dispatched.taskRef })).toEqual({ ok: false, error: 'live_session_inactive' });
  });

  it('resolves case-insensitive aliases and word-boundary phrases, rejects placeholders and ambiguity without polluting whitelist, and keeps alias lookups scoped', () => {
    let activeName = 'deck_other_brain';
    let hostSessions = [
      { name: 'deck_welcome_brain', project: 'welcome', state: 'idle', isSub: false, label: 'Welcome', runtimeType: 'transport' as const, agentType: 'agy-sdk' },
      { name: 'deck_app_brain', project: 'app', state: 'idle', isSub: false, label: 'Brain', runtimeType: 'transport' as const, agentType: 'agy-sdk' },
      { name: 'deck_sub_worker1', project: 'app', state: 'running', isSub: true, label: 'W1', runtimeType: 'transport' as const, agentType: 'codex-sdk' },
      { name: 'deck_other_brain', project: 'other', state: 'running', isSub: false, label: 'Other', runtimeType: 'transport' as const, agentType: 'claude-code-sdk' },
    ];
    bridge.registerHost({
      getCurrentScope: () => currentScope,
      getSessions: () => hostSessions,
      getActiveSessionName: () => activeName,
      getCurrentServerId: () => currentScope?.serverId ?? null,
      sendMessage: sendMessage as never,
      stopSession: stopSession as never,
    });

    // Placeholder / hallucinated names MUST fail closed with diagnostics and never pollute activeRefByScopeSession.
    for (const badName of ['terminal-session', 'assistant', 'default']) {
      const res = bridge.dispatchToBrain({ session_name: badName, instruction: 'hi' });
      expect(res).toMatchObject({
        ok: false,
        error: 'target_session_not_found',
        activeSession: 'deck_other_brain',
      });
      expect(Array.isArray(res.availableSessions)).toBe(true);
      expect((res.availableSessions as Array<{ name: string }>).map((s) => s.name)).toContain('deck_welcome_brain');
    }
    expect(sendMessage).not.toHaveBeenCalled();
    expect(bridge.hasTrackedSessions()).toBe(false);

    // Multi-candidate ambiguity when neither match is active MUST fail closed (never guess).
    const ambig = bridge.dispatchToBrain({ session_name: 'app', instruction: 'hi' });
    expect(ambig).toMatchObject({
      ok: false,
      error: 'target_session_not_found',
      ambiguous: true,
      activeSession: 'deck_other_brain',
    });
    expect(sendMessage).not.toHaveBeenCalled();
    expect(bridge.hasTrackedSessions()).toBe(false);

    // When one matching candidate IS the active session, disambiguate cleanly to it.
    activeName = 'deck_app_brain';
    const disambig = bridge.dispatchToBrain({ session_name: 'app', instruction: 'run check' });
    expect(disambig).toMatchObject({ ok: true, sessionName: 'deck_app_brain', project: 'app' });
    expect(sendMessage).toHaveBeenLastCalledWith('deck_app_brain', 'run check', currentScope);

    // Alias matching with wrong explicit project MUST return target_project_mismatch.
    expect(bridge.dispatchToBrain({ session_name: 'Project Welcome', project: 'other', instruction: 'nope' })).toEqual({
      ok: false,
      error: 'target_project_mismatch',
    });

    // Word-boundary phrase "Project Welcome" resolves to deck_welcome_brain.
    const welcomed = bridge.dispatchToBrain({ session_name: 'Project Welcome', instruction: 'say hi' });
    expect(welcomed).toMatchObject({ ok: true, sessionName: 'deck_welcome_brain', project: 'welcome' });
    expect(sendMessage).toHaveBeenLastCalledWith('deck_welcome_brain', 'say hi', currentScope);

    // query_task_status and stop_task accept friendly alias strictly inside currentScope.
    expect(bridge.queryTaskStatus({ session_name: 'Welcome' })).toMatchObject({
      ok: true,
      taskRef: welcomed.taskRef,
      sessionName: 'deck_welcome_brain',
      status: 'dispatched',
    });

    // Switching server scope prevents alias lookup from hitting srv-1's task.
    currentScope = { accountScope: 'acct-a', serverId: 'srv-2', externalRelayOrigin: null, accountUserId: 'user-a' };
    expect(bridge.queryTaskStatus({ session_name: 'Welcome' })).toEqual({ ok: false, error: 'task_not_tracked' });
    expect(bridge.stopTask({ session_name: 'Welcome' })).toEqual({ ok: false, error: 'task_not_tracked' });

    // Switch back to srv-1: stop_task via friendly alias stops canonical deck_welcome_brain.
    currentScope = { accountScope: 'acct-a', serverId: 'srv-1', externalRelayOrigin: null, accountUserId: 'user-a' };
    expect(bridge.stopTask({ session_name: 'Project Welcome' })).toMatchObject({
      ok: true,
      taskRef: welcomed.taskRef,
      sessionName: 'deck_welcome_brain',
      status: 'stopped',
    });
    expect(stopSession).toHaveBeenCalledWith(
      'deck_welcome_brain',
      false,
      expect.objectContaining({ serverId: 'srv-1' }),
      expect.objectContaining({ sessionName: 'deck_welcome_brain' }),
    );

    // Historical read-only lookup still works via alias even after host stops listing the session.
    hostSessions = hostSessions.filter((s) => s.name !== 'deck_welcome_brain');
    expect(bridge.queryTaskStatus({ session_name: 'welcome' })).toMatchObject({
      ok: true,
      taskRef: welcomed.taskRef,
      sessionName: 'deck_welcome_brain',
      status: 'stopped',
    });
  });

  it('blocks placeholder variants from fuzzy-matching similar non-exact sessions across dispatch/query/stop and disambiguates project-only calls', () => {
    let activeName = 'deck_other_brain';
    bridge.registerHost({
      getCurrentScope: () => currentScope,
      getSessions: () => [
        { name: 'deck_terminal_brain', project: 'terminal', state: 'idle', isSub: false, label: 'Terminal', runtimeType: 'transport', agentType: 'agy-sdk' },
        { name: 'deck_asst_ui', project: 'assistant-ui', state: 'idle', isSub: false, label: 'Assistant UI', runtimeType: 'transport', agentType: 'agy-sdk' },
        { name: 'deck_default_theme', project: 'default-theme', state: 'idle', isSub: false, label: 'Default Theme', runtimeType: 'transport', agentType: 'agy-sdk' },
        { name: 'deck_sess_mgr', project: 'session-manager', state: 'idle', isSub: false, label: 'Session Manager', runtimeType: 'transport', agentType: 'agy-sdk' },
        { name: 'deck_welcome_brain', project: 'welcome', state: 'idle', isSub: false, label: 'Welcome', runtimeType: 'transport', agentType: 'agy-sdk' },
        { name: 'deck_app_brain', project: 'app', state: 'idle', isSub: false, label: 'Brain', runtimeType: 'transport', agentType: 'agy-sdk' },
        { name: 'deck_sub_worker1', project: 'app', state: 'running', isSub: true, label: 'W1', runtimeType: 'transport', agentType: 'codex-sdk' },
        { name: 'deck_other_brain', project: 'other', state: 'running', isSub: false, label: 'Other', runtimeType: 'transport', agentType: 'claude-code-sdk' },
      ],
      getActiveSessionName: () => activeName,
      getCurrentServerId: () => currentScope?.serverId ?? null,
      sendMessage: sendMessage as never,
      stopSession: stopSession as never,
    });

    // Placeholder words and separator variants MUST NOT fuzzy-match similar real projects.
    for (const badName of ['terminal-session', 'terminal session', 'terminal_session', 'assistant', 'default', 'session', 'active-brain', 'default project']) {
      const res = bridge.dispatchToBrain({ session_name: badName, instruction: 'hi' });
      expect(res, badName).toMatchObject({
        ok: false,
        error: 'target_session_not_found',
        activeSession: 'deck_other_brain',
      });
      expect(Array.isArray(res.availableSessions)).toBe(true);
    }
    // Project-only fuzzy fallback must also reject generic placeholder terms.
    for (const badProject of ['assistant', 'default', 'session']) {
      const res = bridge.dispatchToBrain({ project: badProject, instruction: 'hi' });
      expect(res, badProject).toMatchObject({
        ok: false,
        error: 'target_session_not_found',
        activeSession: 'deck_other_brain',
      });
    }
    expect(sendMessage).not.toHaveBeenCalled();
    expect(bridge.hasTrackedSessions()).toBe(false);

    // Positive check: "Project Welcome" still resolves cleanly, and non-generic reverse match works.
    expect(bridge.dispatchToBrain({ session_name: 'Project Welcome', instruction: 'hello' }))
      .toMatchObject({ ok: true, sessionName: 'deck_welcome_brain', project: 'welcome' });

    // Generic label "Brain" must NOT reverse-match unrelated phrase "mystery brain".
    expect(bridge.dispatchToBrain({ session_name: 'mystery brain', instruction: 'nope' }))
      .toMatchObject({ ok: false, error: 'target_session_not_found' });

    // Even when a real task IS active on deck_terminal_brain, placeholder "terminal-session" must NOT query or stop it.
    const termTask = bridge.dispatchToBrain({ session_name: 'deck_terminal_brain', instruction: 'ls' });
    expect(termTask).toMatchObject({ ok: true, sessionName: 'deck_terminal_brain' });
    expect(bridge.queryTaskStatus({ session_name: 'terminal-session' })).toEqual({ ok: false, error: 'task_not_tracked' });
    expect(bridge.stopTask({ session_name: 'terminal-session' })).toEqual({ ok: false, error: 'task_not_tracked' });
    expect(stopSession).not.toHaveBeenCalled();

    // Project-only ambiguity: when neither matching session is active, reject instead of picking array[0].
    expect(bridge.dispatchToBrain({ project: 'app', instruction: 'check' })).toMatchObject({
      ok: false,
      error: 'target_session_not_found',
      ambiguous: true,
      activeSession: 'deck_other_brain',
    });

    // When the SECOND matching session IS active, project-only dispatch MUST pick deck_sub_worker1 (not deck_app_brain).
    activeName = 'deck_sub_worker1';
    expect(bridge.dispatchToBrain({ project: 'app', instruction: 'check active' }))
      .toMatchObject({ ok: true, sessionName: 'deck_sub_worker1', project: 'app' });
    expect(sendMessage).toHaveBeenLastCalledWith('deck_sub_worker1', 'check active', currentScope);
  });

  it('appends unclipped anti-redispatch suffix on done and failed spoken reports even for ultra-long summaries and session names', async () => {
    // Case 1: completed with 260-char summary on normal session name.
    const d1 = bridge.dispatchToBrain({ session_name: 'deck_app_brain', instruction: 'Inspect build logs' });
    expect(d1.ok).toBe(true);
    bridge.ingestSessionEvent({
      type: 'idle',
      sessionName: 'deck_app_brain',
      serverId: 'srv-1',
      accountUserId: 'user-a',
      accountScope: 'acct-a',
      text: 'A'.repeat(260),
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(injectSpokenEvent).toHaveBeenCalledTimes(1);
    const doneSpoken = String(injectSpokenEvent.mock.calls[0]![0]);
    expect(Array.from(doneSpoken).length).toBeLessThanOrEqual(BRAIN_SUMMARY_MAX_CHARS);
    expect(doneSpoken.endsWith(BRAIN_TERMINAL_NO_REDISPATCH_SUFFIX)).toBe(true);
    expect(doneSpoken).toContain('Task update (deck_app_brain, done):');

    // Case 2: error with 260-char summary on normal session name.
    const d2 = bridge.dispatchToBrain({ session_name: 'deck_proc_brain', instruction: 'Deploy staging' });
    expect(d2.ok).toBe(true);
    bridge.ingestSessionEvent({
      type: 'error',
      sessionName: 'deck_proc_brain',
      serverId: 'srv-1',
      accountUserId: 'user-a',
      accountScope: 'acct-a',
      error: 'E'.repeat(260),
    });
    await vi.advanceTimersByTimeAsync(350);
    expect(injectSpokenEvent).toHaveBeenCalledTimes(2);
    const failedSpoken = String(injectSpokenEvent.mock.calls[1]![0]);
    expect(Array.from(failedSpoken).length).toBeLessThanOrEqual(BRAIN_SUMMARY_MAX_CHARS);
    expect(failedSpoken.endsWith(BRAIN_TERMINAL_NO_REDISPATCH_SUFFIX)).toBe(true);
    expect(failedSpoken).toContain('Task update (deck_proc_brain, failed):');

    // Case 3: ultra-long 120-char session name + 260-char summary still preserves exact suffix within cap.
    const longSessionName = `deck_${'very_long_project_name_'.repeat(5)}brain`;
    expect(longSessionName.length).toBeGreaterThan(100);
    bridge.registerHost({
      getCurrentScope: () => currentScope,
      getSessions: () => [
        { name: longSessionName, project: 'long', state: 'idle', isSub: false, label: 'Long', runtimeType: 'transport', agentType: 'agy-sdk' },
      ],
      getActiveSessionName: () => longSessionName,
      getCurrentServerId: () => currentScope?.serverId ?? null,
      sendMessage: sendMessage as never,
      stopSession: stopSession as never,
    });
    const d3 = bridge.dispatchToBrain({ session_name: longSessionName, instruction: 'Summarize long session' });
    expect(d3.ok).toBe(true);
    bridge.ingestSessionEvent({
      type: 'error',
      sessionName: longSessionName,
      serverId: 'srv-1',
      accountUserId: 'user-a',
      accountScope: 'acct-a',
      error: 'Z'.repeat(260),
    });
    await vi.advanceTimersByTimeAsync(350);
    expect(injectSpokenEvent).toHaveBeenCalledTimes(3);
    const longSpoken = String(injectSpokenEvent.mock.calls[2]![0]);
    expect(Array.from(longSpoken).length).toBeLessThanOrEqual(BRAIN_SUMMARY_MAX_CHARS);
    expect(longSpoken.endsWith(BRAIN_TERMINAL_NO_REDISPATCH_SUFFIX)).toBe(true);

    // Direct helper check for both outcomes including Unicode code points (emoji).
    const direct = formatTerminalSpokenReport('deck_emoji_brain', 'done', '🚀'.repeat(200));
    expect(Array.from(direct).length).toBeLessThanOrEqual(BRAIN_SUMMARY_MAX_CHARS);
    expect(direct.endsWith(BRAIN_TERMINAL_NO_REDISPATCH_SUFFIX)).toBe(true);
  });

  it('enforces 15s normalized post-completion duplicate cooldown with scope isolation and clean bypass on different/stopped/reset/expired retries', () => {
    // Complete an instruction on srv-1 / deck_app_brain.
    const first = bridge.dispatchToBrain({ session_name: 'deck_app_brain', instruction: 'Check Status' });
    expect(first.ok).toBe(true);
    const firstRef = String(first.taskRef);
    bridge.ingestSessionEvent({
      type: 'idle',
      sessionName: 'deck_app_brain',
      serverId: 'srv-1',
      accountUserId: 'user-a',
      accountScope: 'acct-a',
      text: 'All services green',
    });
    sendMessage.mockClear();

    // Whitespace/case variant within cooldown MUST be blocked without calling host.sendMessage.
    const dup = bridge.dispatchToBrain({ session_name: 'deck_app_brain', instruction: '  check   STATUS  ' });
    expect(dup).toEqual({
      ok: false,
      error: 'recently_completed_duplicate',
      taskRef: firstRef,
      sessionName: 'deck_app_brain',
      status: 'completed',
      lastSummary: 'All services green',
      retryAfterMs: BRAIN_RECENT_COMPLETION_COOLDOWN_MS,
    });
    expect(sendMessage).not.toHaveBeenCalled();

    // Different instruction on the SAME session is allowed.
    const diffInstr = bridge.dispatchToBrain({ session_name: 'deck_app_brain', instruction: 'Run lint' });
    expect(diffInstr.ok).toBe(true);
    bridge.ingestSessionEvent({
      type: 'error',
      sessionName: 'deck_app_brain',
      serverId: 'srv-1',
      accountUserId: 'user-a',
      accountScope: 'acct-a',
      error: 'Lint failed',
    });

    // Error terminal state ALSO enforces cooldown on normalized duplicates.
    sendMessage.mockClear();
    expect(bridge.dispatchToBrain({ session_name: 'deck_app_brain', instruction: 'run   lint' })).toMatchObject({
      ok: false,
      error: 'recently_completed_duplicate',
      taskRef: diffInstr.taskRef,
      sessionName: 'deck_app_brain',
      status: 'error',
      lastSummary: 'Lint failed',
    });
    expect(sendMessage).not.toHaveBeenCalled();

    // Same instruction on a DIFFERENT session is allowed.
    expect(bridge.dispatchToBrain({ session_name: 'deck_proc_brain', instruction: 'check status' }).ok).toBe(true);

    // Same instruction on a DIFFERENT server scope (srv-2) MUST NOT hit srv-1's cooldown.
    currentScope = { accountScope: 'acct-a', serverId: 'srv-2', externalRelayOrigin: null, accountUserId: 'user-a' };
    expect(bridge.dispatchToBrain({ session_name: 'deck_app_brain', instruction: 'check status' }).ok).toBe(true);

    // Exact boundary check on srv-1: 14,999ms rejects with retryAfterMs === 1; 15,000ms allows.
    currentScope = { accountScope: 'acct-a', serverId: 'srv-1', externalRelayOrigin: null, accountUserId: 'user-a' };
    vi.advanceTimersByTime(BRAIN_RECENT_COMPLETION_COOLDOWN_MS - 1);
    sendMessage.mockClear();
    const atBoundary = bridge.dispatchToBrain({ session_name: 'deck_app_brain', instruction: 'check status' });
    expect(atBoundary).toEqual({
      ok: false,
      error: 'recently_completed_duplicate',
      taskRef: firstRef,
      sessionName: 'deck_app_brain',
      status: 'completed',
      lastSummary: 'All services green',
      retryAfterMs: 1,
    });
    expect(sendMessage).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(bridge.dispatchToBrain({ session_name: 'deck_app_brain', instruction: 'check status' }).ok).toBe(true);

    // Manual stopTask ('stopped') MUST allow immediate retry with no cooldown.
    expect(bridge.stopTask({ session_name: 'deck_app_brain' })).toMatchObject({ ok: true, status: 'stopped' });
    expect(bridge.dispatchToBrain({ session_name: 'deck_app_brain', instruction: 'check status' }).ok).toBe(true);

    // reset() clears cooldown immediately while keeping host/binding intact.
    bridge.ingestSessionEvent({
      type: 'idle',
      sessionName: 'deck_app_brain',
      serverId: 'srv-1',
      accountUserId: 'user-a',
      accountScope: 'acct-a',
      text: 'Done again',
    });
    expect(bridge.dispatchToBrain({ session_name: 'deck_app_brain', instruction: 'check status' }))
      .toMatchObject({ ok: false, error: 'recently_completed_duplicate' });
    bridge.reset();
    expect(bridge.dispatchToBrain({ session_name: 'deck_app_brain', instruction: 'check status' }).ok).toBe(true);

    // unbindLiveSession() + bindLiveSession() clears cooldown immediately.
    bridge.ingestSessionEvent({
      type: 'idle',
      sessionName: 'deck_app_brain',
      serverId: 'srv-1',
      accountUserId: 'user-a',
      accountScope: 'acct-a',
      text: 'Done third time',
    });
    expect(bridge.dispatchToBrain({ session_name: 'deck_app_brain', instruction: 'check status' }))
      .toMatchObject({ ok: false, error: 'recently_completed_duplicate' });
    bridge.unbindLiveSession();
    bridge.bindLiveSession({
      sessionEpoch: 2,
      isProviderReady: () => providerReady,
      isSpeaking: () => speaking,
      isPlaybackActive: () => playbackActive,
      injectSpokenEvent: injectSpokenEvent as never,
    });
    expect(bridge.dispatchToBrain({ session_name: 'deck_app_brain', instruction: 'check status' }).ok).toBe(true);
  });
});
