import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  GlobalVoiceDictationAck,
  GlobalVoiceDictationCommand,
  GlobalVoiceDictationEventEnvelope,
  GlobalVoiceEnginePreference,
} from '@shared/pc-voice-global.js';

const mockRemoteState = {
  value: {
    providers: [{ deviceId: 'official-asr', displayName: '官方', modelLabel: 'Qwen3-ASR 1.7B', online: true }],
    primaryDeviceId: 'official-asr' as string | null,
  },
  listeners: new Set<() => void>(),
};

const mockVoiceInput = {
  listening: false,
  busy: false,
  lastError: null as string | null,
  startListening: vi.fn(),
  stopListening: vi.fn(),
  isListening: vi.fn(() => mockVoiceInput.listening),
  hasActiveVoiceSession: vi.fn(() => mockVoiceInput.listening || mockVoiceInput.busy),
  getLastError: vi.fn(() => mockVoiceInput.lastError),
  isVoicePermissionErrorText: vi.fn((raw: string) => /permission|not-allowed/i.test(raw)),
};

vi.mock('../src/remote-voice-client.js', () => ({
  getRemoteVoiceState: () => mockRemoteState.value,
  subscribeRemoteVoiceState: (cb: () => void) => {
    mockRemoteState.listeners.add(cb);
    return () => { mockRemoteState.listeners.delete(cb); };
  },
}));

vi.mock('../src/remote-voice-provider.js', () => ({
  getLocalPcAppRemoteDeviceId: () => 'local-pc-1',
}));

const mockPrimaryAccountSynced = new Set<(userId: string | null) => void>();

vi.mock('../src/multi-relay.js', () => ({
  subscribePcPrimaryAccountSynced: (cb: (userId: string | null) => void) => {
    mockPrimaryAccountSynced.add(cb);
    return () => { mockPrimaryAccountSynced.delete(cb); };
  },
}));

vi.mock('../src/components/VoiceInput.js', () => mockVoiceInput);

const { mountPcGlobalVoiceBridge } = await import('../src/pc-global-voice-bridge.js');

function makeVoiceBridge() {
  const prefs: GlobalVoiceEnginePreference[] = [];
  const events: GlobalVoiceDictationEventEnvelope[] = [];
  const acks: GlobalVoiceDictationAck[] = [];
  let commandListener: ((cmd: GlobalVoiceDictationCommand) => void) | null = null;
  return {
    prefs,
    events,
    acks,
    emitCommand: (cmd: GlobalVoiceDictationCommand) => commandListener?.(cmd),
    bridge: {
      setEnginePreference: vi.fn((pref: GlobalVoiceEnginePreference) => { prefs.push(pref); return true; }),
      subscribeGlobalDictationCommand: vi.fn((cb: (cmd: GlobalVoiceDictationCommand) => void) => {
        commandListener = cb;
        return () => { commandListener = null; };
      }),
      sendGlobalDictationEvent: vi.fn((env: GlobalVoiceDictationEventEnvelope) => { events.push(env); return true; }),
      ackGlobalDictation: vi.fn((ack: GlobalVoiceDictationAck) => { acks.push(ack); return true; }),
    },
  };
}

describe('mountPcGlobalVoiceBridge', () => {
  beforeEach(() => {
    mockRemoteState.value = {
      providers: [{ deviceId: 'official-asr', displayName: '官方', modelLabel: 'Qwen3-ASR 1.7B', online: true }],
      primaryDeviceId: 'official-asr',
    };
    mockRemoteState.listeners.clear();
    mockVoiceInput.listening = false;
    mockVoiceInput.busy = false;
    mockVoiceInput.lastError = null;
    mockVoiceInput.startListening.mockReset();
    mockVoiceInput.stopListening.mockReset();
    mockVoiceInput.stopListening.mockResolvedValue(undefined);
  });

  it('syncs engine preference on mount, switch, auth loss, and unmount', () => {
    const { bridge, prefs } = makeVoiceBridge();
    const unmount = mountPcGlobalVoiceBridge({ voiceBridge: bridge, isAuthenticated: () => true });
    expect(prefs).toEqual([{ mode: 'remote', providerId: 'official-asr' }]);

    mockRemoteState.value = { ...mockRemoteState.value, primaryDeviceId: null };
    for (const cb of mockRemoteState.listeners) cb();
    expect(prefs[prefs.length - 1]).toEqual({ mode: 'local' });

    mockRemoteState.value = { ...mockRemoteState.value, primaryDeviceId: 'official-asr' };
    for (const cb of mockRemoteState.listeners) cb();
    expect(prefs[prefs.length - 1]).toEqual({ mode: 'remote', providerId: 'official-asr' });

    unmount();
    expect(prefs[prefs.length - 1]).toEqual({ mode: 'local' });

    // Unauthenticated always pushes local
    const unauth = makeVoiceBridge();
    mountPcGlobalVoiceBridge({ voiceBridge: unauth.bridge, isAuthenticated: () => false });
    expect(unauth.prefs).toEqual([{ mode: 'local' }]);
  });

  it('delegates start/events/stop to VoiceInput with scoped level/loading callbacks and encoded projectKey', async () => {
    let capturedOnResult: ((text: string, isFinal: boolean) => void) | null = null;
    let capturedOpts: {
      projectKey?: string;
      rejectIfBusy?: boolean;
      onLevel?: (v: number) => void;
      onModelLoading?: (l: boolean, v?: string) => void;
    } | undefined;

    mockVoiceInput.startListening.mockImplementation(async (onResult, onListening, _onError, opts) => {
      capturedOnResult = onResult;
      capturedOpts = opts;
      onListening?.(true);
      return true;
    });
    mockVoiceInput.stopListening.mockImplementation(async () => {
      capturedOnResult?.('最终结果', true);
    });

    const { bridge, events, acks, emitCommand } = makeVoiceBridge();
    const unmount = mountPcGlobalVoiceBridge({
      voiceBridge: bridge,
      isAuthenticated: () => true,
      getProjectKey: () => 'srv-b::myapp',
    });

    emitCommand({ action: 'start', sessionId: 's1', locale: 'zh-CN' });
    await Promise.resolve();
    await Promise.resolve();

    expect(capturedOpts?.projectKey).toBe('srv-b::myapp');
    expect(capturedOpts?.rejectIfBusy).toBe(true);
    expect(typeof capturedOpts?.onLevel).toBe('function');
    expect(typeof capturedOpts?.onModelLoading).toBe('function');
    expect(acks).toContainEqual({ sessionId: 's1', action: 'start', ok: true });

    capturedOpts?.onModelLoading?.(true, 'qwen3-1.7b');
    capturedOpts?.onLevel?.(0.65);
    capturedOnResult?.('部分', false);
    expect(events).toEqual([
      { sessionId: 's1', event: { type: 'start' } },
      { sessionId: 's1', event: { type: 'loading', variant: 'qwen3-1.7b' } },
      { sessionId: 's1', event: { type: 'level', value: 0.65 } },
      { sessionId: 's1', event: { type: 'result', text: '部分', isFinal: false } },
    ]);

    emitCommand({ action: 'stop', sessionId: 's1' });
    await Promise.resolve();
    await Promise.resolve();
    expect(mockVoiceInput.stopListening).toHaveBeenCalledWith({ abort: false });
    expect(events).toContainEqual({ sessionId: 's1', event: { type: 'result', text: '最终结果', isFinal: true } });
    expect(events[events.length - 1]).toEqual({ sessionId: 's1', event: { type: 'end' } });
    expect(acks[acks.length - 1]).toEqual({ sessionId: 's1', action: 'stop', ok: true });

    unmount();
  });

  it('rejects start when in-app voice is starting, active, or draining and guards late start after early abort', async () => {
    const { bridge, acks, emitCommand } = makeVoiceBridge();
    const unmount = mountPcGlobalVoiceBridge({ voiceBridge: bridge, isAuthenticated: () => true });

    // Busy while starting or draining (isListening() === false, hasActiveVoiceSession() === true)
    mockVoiceInput.listening = false;
    mockVoiceInput.busy = true;
    emitCommand({ action: 'start', sessionId: 'starting-busy' });
    await Promise.resolve();
    expect(acks[acks.length - 1]).toEqual({ sessionId: 'starting-busy', action: 'start', ok: false, error: 'in_app_voice_active' });
    expect(mockVoiceInput.startListening).not.toHaveBeenCalled();

    // Busy while listening
    mockVoiceInput.busy = false;
    mockVoiceInput.listening = true;
    emitCommand({ action: 'start', sessionId: 'busy' });
    await Promise.resolve();
    expect(acks[acks.length - 1]).toEqual({ sessionId: 'busy', action: 'start', ok: false, error: 'in_app_voice_active' });
    expect(mockVoiceInput.startListening).not.toHaveBeenCalled();

    // Stop arrives before delayed start -> start MUST NOT open mic
    mockVoiceInput.listening = false;
    emitCommand({ action: 'stop', sessionId: 'late-start', abort: true });
    await Promise.resolve();
    emitCommand({ action: 'start', sessionId: 'late-start' });
    await Promise.resolve();
    expect(mockVoiceInput.startListening).not.toHaveBeenCalled();
    expect(acks[acks.length - 1]).toEqual({ sessionId: 'late-start', action: 'start', ok: false, error: 'aborted' });

    unmount();
  });

  it('acks start immediately before engine readiness and aborts a capture while startListening is still pending', async () => {
    let resolveStart!: (value: boolean) => void;
    let capturedOnListening: ((listening: boolean) => void) | null = null;
    mockVoiceInput.startListening.mockImplementation((_onResult, onListening) => {
      capturedOnListening = onListening;
      return new Promise<boolean>((resolve) => {
        resolveStart = resolve;
      });
    });

    const { bridge, events, acks, emitCommand } = makeVoiceBridge();
    const unmount = mountPcGlobalVoiceBridge({ voiceBridge: bridge, isAuthenticated: () => true });

    emitCommand({ action: 'start', sessionId: 'slow-start', locale: 'zh-CN' });
    // Session acceptance ack must arrive before startListening settles
    expect(acks).toEqual([{ sessionId: 'slow-start', action: 'start', ok: true }]);

    capturedOnListening?.(true);
    expect(events).toEqual([{ sessionId: 'slow-start', event: { type: 'start' } }]);

    emitCommand({ action: 'stop', sessionId: 'slow-start', abort: true });
    await Promise.resolve();
    // stopListening must be called immediately even before startListening resolves
    expect(mockVoiceInput.stopListening).toHaveBeenCalledTimes(1);
    expect(mockVoiceInput.stopListening).toHaveBeenCalledWith({ abort: true });

    // Resolving startListening later must NOT call stopListening a second time
    resolveStart(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(mockVoiceInput.stopListening).toHaveBeenCalledTimes(1);
    expect(acks).toContainEqual({ sessionId: 'slow-start', action: 'stop', ok: true });

    unmount();
  });

  it('does not start replacement session B if cancelled, superseded, or unmounted while waiting for session A stop', async () => {
    let resolveStopA!: () => void;
    mockVoiceInput.startListening.mockImplementation(async (_onRes, onListening) => {
      onListening?.(true);
      return true;
    });
    mockVoiceInput.stopListening.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveStopA = resolve; }),
    );

    const { bridge, acks, emitCommand } = makeVoiceBridge();
    const unmount = mountPcGlobalVoiceBridge({ voiceBridge: bridge, isAuthenticated: () => true });

    emitCommand({ action: 'start', sessionId: 'A' });
    await Promise.resolve();
    await Promise.resolve();
    expect(mockVoiceInput.startListening).toHaveBeenCalledTimes(1);

    // Cancel B while A's abort stop is still in flight
    emitCommand({ action: 'start', sessionId: 'B' });
    await Promise.resolve();
    emitCommand({ action: 'stop', sessionId: 'B', abort: true });
    await Promise.resolve();

    resolveStopA();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(mockVoiceInput.startListening).toHaveBeenCalledTimes(1);
    expect(acks).not.toContainEqual({ sessionId: 'B', action: 'start', ok: true });

    // Supersede D with E while C's stop is in flight -> only E starts
    emitCommand({ action: 'start', sessionId: 'C' });
    await Promise.resolve();
    await Promise.resolve();
    mockVoiceInput.startListening.mockClear();
    let resolveStop2!: () => void;
    mockVoiceInput.stopListening.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveStop2 = resolve; }),
    );
    emitCommand({ action: 'start', sessionId: 'D' });
    await Promise.resolve();
    emitCommand({ action: 'start', sessionId: 'E' });
    await Promise.resolve();
    resolveStop2();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(mockVoiceInput.startListening).toHaveBeenCalledTimes(1);
    expect(acks).not.toContainEqual({ sessionId: 'D', action: 'start', ok: true });
    expect(acks).toContainEqual({ sessionId: 'E', action: 'start', ok: true });

    // Unmount while waiting on stop -> F never starts
    mockVoiceInput.startListening.mockClear();
    let resolveStop3!: () => void;
    mockVoiceInput.stopListening.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveStop3 = resolve; }),
    );
    emitCommand({ action: 'start', sessionId: 'F' });
    await Promise.resolve();
    unmount();
    resolveStop3();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(mockVoiceInput.startListening).not.toHaveBeenCalled();
  });

  it('forces remote preference re-push on primary account sync for older Electron shells and respects auth/unmount', () => {
    const { bridge, prefs } = makeVoiceBridge();
    let authed = true;
    mockRemoteState.value = {
      providers: [{ deviceId: 'asr_official', displayName: '官方', modelLabel: 'Qwen3-ASR 1.7B', online: true }],
      primaryDeviceId: 'asr_official',
    };
    const unmount = mountPcGlobalVoiceBridge({
      voiceBridge: bridge,
      isAuthenticated: () => authed,
    });
    expect(prefs).toEqual([{ mode: 'remote', providerId: 'asr_official' }]);

    // Older shell silently clears main-process preference to local after setActiveAccount.
    // Verified non-null sync MUST bypass lastSentPref dedup and force re-push.
    for (const cb of mockPrimaryAccountSynced) cb('user-1');
    expect(prefs).toEqual([
      { mode: 'remote', providerId: 'asr_official' },
      { mode: 'remote', providerId: 'asr_official' },
    ]);

    // null userId or unauthenticated state MUST NOT re-push remote.
    for (const cb of mockPrimaryAccountSynced) cb(null);
    authed = false;
    for (const cb of mockPrimaryAccountSynced) cb('user-1');
    expect(prefs).toHaveLength(2);

    // Unmount unsubscribes cleanly.
    authed = true;
    unmount();
    const afterUnmountCount = prefs.length;
    for (const cb of mockPrimaryAccountSynced) cb('user-1');
    expect(prefs).toHaveLength(afterUnmountCount);
  });
});
