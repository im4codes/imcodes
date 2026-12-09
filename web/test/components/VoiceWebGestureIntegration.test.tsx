/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/preact';

const nativeListeners: Record<string, (data: any) => void> = {};
const systemSpeechListeners: Record<string, (data: any) => void> = {};
const nativeBridge = vi.hoisted(() => ({
  available: vi.fn(),
  checkPermissions: vi.fn(),
  requestPermissions: vi.fn(),
  addListener: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  prewarm: vi.fn(),
  performHaptic: vi.fn(),
}));
const systemSpeechBridge = vi.hoisted(() => ({
  available: vi.fn(),
  checkPermissions: vi.fn(),
  requestPermissions: vi.fn(),
  addListener: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
}));

vi.mock('@capacitor/core', () => ({
  registerPlugin: () => nativeBridge,
}));

vi.mock('@capgo/capacitor-speech-recognition', () => ({
  SpeechRecognition: systemSpeechBridge,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts?.error ? `${key}:${String(opts.error)}` : key,
    i18n: { language: 'zh-CN' },
  }),
}));

vi.mock('../../src/screen-awake.js', () => ({
  holdScreenAwake: () => () => {},
}));

vi.mock('../../src/components/AtPicker.js', () => ({
  AtPicker: () => null,
}));

vi.mock('../../src/components/P2pConfigPanel.js', () => ({
  P2pConfigPanel: () => null,
}));

vi.mock('../../src/components/p2p-combos.js', () => ({
  useP2pCustomCombos: () => ({ allCombos: { presets: [], custom: [] } }),
}));

vi.mock('../../src/hooks/useSwipeBack.js', () => ({
  useSwipeBack: () => ({ current: null }),
}));

vi.mock('../../src/hooks/useMachines.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../src/hooks/useMachines.js')>();
  return {
    ...orig,
    useMachines: () => ({
      machines: [],
      filtered: [],
      loaded: true,
      loading: false,
      error: null,
      stale: false,
      refetch: vi.fn(),
    }),
  };
});

vi.mock('../../src/api.js', () => ({
  uploadFile: vi.fn(),
  deleteAttachment: vi.fn().mockResolvedValue(undefined),
  fetchSessionSupervisorDefaults: vi.fn().mockResolvedValue(null),
  saveSessionSupervisorDefaults: vi.fn().mockResolvedValue({}),
  getUserPref: vi.fn().mockResolvedValue(null),
  saveUserPref: vi.fn().mockResolvedValue(undefined),
  onUserPrefChanged: vi.fn(() => () => {}),
  apiFetch: vi.fn().mockResolvedValue({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] } }),
}));

import { SessionControls } from '../../src/components/SessionControls.js';
import * as VoiceInput from '../../src/components/VoiceInput.js';
import { resetRemoteVoiceClientForTesting } from '../../src/remote-voice-client.js';
import type { SessionInfo } from '../../src/types.js';

const makeSession = (): SessionInfo => ({
  name: 'deck_main',
  project: 'main',
  role: 'main',
  agentType: 'claude-code-sdk',
  state: 'idle',
  runtimeType: 'transport',
  projectDir: '/tmp/project',
});

const makeQuickData = () => ({
  data: { history: [], sessionHistory: {}, commands: [], phrases: [] },
  loaded: true,
  recordHistory: vi.fn(),
  refresh: vi.fn(),
  addCommand: vi.fn(),
  addPhrase: vi.fn(),
  removeCommand: vi.fn(),
  removePhrase: vi.fn(),
} as any);

interface FakeRecInstance {
  startCallDepthInsideGesture: boolean;
  onstart: (() => void) | null;
  onaudiostart: (() => void) | null;
  onresult: ((event: any) => void) | null;
  onerror: ((event: any) => void) | null;
  onend: (() => void) | null;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  abort: ReturnType<typeof vi.fn>;
}

describe('Mobile Web Speech real integration (SessionControls + VoiceOverlay + VoiceInput)', () => {
  let instances: FakeRecInstance[] = [];
  let inUserGesture = false;
  let origTouchPoints: PropertyDescriptor | undefined;
  let origPermissions: PropertyDescriptor | undefined;

  const stubMicPermissionState = (
    queryImpl: (() => Promise<{ state: string; addEventListener?: any; removeEventListener?: any }>) | undefined,
  ): void => {
    Object.defineProperty(navigator, 'permissions', {
      configurable: true,
      value: queryImpl ? { query: vi.fn(queryImpl) } : undefined,
    });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    sessionStorage.clear();
    localStorage.clear();
    instances = [];
    inUserGesture = false;
    resetRemoteVoiceClientForTesting();
    origTouchPoints = Object.getOwnPropertyDescriptor(navigator, 'maxTouchPoints');
    origPermissions = Object.getOwnPropertyDescriptor(navigator, 'permissions');
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 5 });
    vi.stubGlobal('Capacitor', { isNativePlatform: () => false });

    class FakeSpeechRecognition {
      startCallDepthInsideGesture = false;
      onstart: (() => void) | null = null;
      onaudiostart: (() => void) | null = null;
      onresult: ((event: any) => void) | null = null;
      onerror: ((event: any) => void) | null = null;
      onend: (() => void) | null = null;
      start = vi.fn(() => {
        this.startCallDepthInsideGesture = inUserGesture;
      });
      stop = vi.fn();
      abort = vi.fn();
      constructor() {
        instances.push(this);
      }
    }
    vi.stubGlobal('SpeechRecognition', FakeSpeechRecognition);
  });

  afterEach(async () => {
    await VoiceInput.stopListening({ abort: true });
    resetRemoteVoiceClientForTesting();
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    if (origTouchPoints) Object.defineProperty(navigator, 'maxTouchPoints', origTouchPoints);
    else delete (navigator as { maxTouchPoints?: number }).maxTouchPoints;
    if (origPermissions) Object.defineProperty(navigator, 'permissions', origPermissions);
    else delete (navigator as { permissions?: Permissions }).permissions;
  });

  it('starts Web Speech synchronously inside the embedded mic button gesture, deduplicates pointerdown+click, adopts in VoiceOverlay, and sends transcript', async () => {
    const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    render(
      <SessionControls
        ws={ws}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );

    const micBtn = document.querySelector('.btn-voice-embedded') as HTMLButtonElement;
    expect(micBtn).not.toBeNull();

    inUserGesture = true;
    fireEvent.pointerDown(micBtn, { pointerId: 1, button: 0, pointerType: 'touch', isPrimary: true });
    fireEvent.pointerUp(micBtn, { pointerId: 1, button: 0, pointerType: 'touch', isPrimary: true });
    inUserGesture = false;
    // Trailing synthetic click in same tap must be ignored (no double open/abort)
    fireEvent.click(micBtn);
    await vi.advanceTimersByTimeAsync(0);

    expect(document.querySelector('.voice-overlay')).not.toBeNull();
    expect(instances).toHaveLength(1);
    expect(instances[0].start).toHaveBeenCalledTimes(1);
    expect(instances[0].startCallDepthInsideGesture).toBe(true);
    expect(instances[0].abort).not.toHaveBeenCalled();

    const rec = instances[0];
    rec.onstart?.();
    rec.onresult?.({
      results: {
        length: 1,
        0: { 0: { transcript: '语音按钮测试' }, isFinal: false },
      },
    });
    // Natural browser end before Send promotes interim & lets Send complete immediately
    rec.onend?.();
    await vi.advanceTimersByTimeAsync(0);

    const textarea = document.querySelector('.voice-overlay-text') as HTMLTextAreaElement;
    expect(textarea.value).toBe('语音按钮测试');

    const sendBtn = document.querySelector('.voice-overlay-send') as HTMLButtonElement;
    fireEvent.click(sendBtn);
    await vi.advanceTimersByTimeAsync(0);
    expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
      text: '语音按钮测试',
    }));
  });

  it('primes Web Speech in synchronous pointerdown, aborts silently on short tap to allow typing/paste, and completes hold-to-talk even with lostpointercapture(buttons=0) + early onend', async () => {
    stubMicPermissionState(async () => ({ state: 'granted', addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    render(
      <SessionControls
        ws={ws}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );
    await vi.advanceTimersByTimeAsync(0);

    const input = document.querySelector('.controls-input') as HTMLElement;

    // 1. Short tap: primes in pointerdown, aborts cleanly on <175ms pointerup with zero error banner & focuses composer
    inUserGesture = true;
    fireEvent(input, Object.assign(new Event('pointerdown', { bubbles: true, cancelable: true }), {
      clientX: 160, clientY: 500, pointerId: 1, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
    }));
    inUserGesture = false;
    expect(instances).toHaveLength(1);
    expect(instances[0].startCallDepthInsideGesture).toBe(true);
    await vi.advanceTimersByTimeAsync(50);
    fireEvent(input, Object.assign(new Event('pointerup', { bubbles: true, cancelable: true }), {
      clientX: 160, clientY: 500, pointerId: 1, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
    }));
    await vi.advanceTimersByTimeAsync(0);
    expect(instances[0].abort).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.voice-hold-error-banner')).toBeNull();
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute('contenteditable')).toBe('true');

    // Return to unfocused voice-ready
    input.blur();
    fireEvent.blur(input);
    await vi.advanceTimersByTimeAsync(0);
    expect(input.getAttribute('contenteditable')).toBe('false');

    // 2. Real hold: primes in pointerdown, adopts after 175ms WITHOUT aborting, survives lostpointercapture(buttons=0), emits interim+onend, sends immediately
    inUserGesture = true;
    fireEvent(input, Object.assign(new Event('pointerdown', { bubbles: true, cancelable: true }), {
      clientX: 160, clientY: 500, pointerId: 2, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
    }));
    inUserGesture = false;
    expect(instances).toHaveLength(2);
    expect(instances[1].startCallDepthInsideGesture).toBe(true);
    await vi.advanceTimersByTimeAsync(350);
    expect(instances).toHaveLength(2);
    expect(instances[1].abort).not.toHaveBeenCalled();

    // iOS WebKit lostpointercapture(buttons=0) right after blur/setPointerCapture must NOT abort hold
    fireEvent(input, Object.assign(new Event('lostpointercapture', { bubbles: true, cancelable: true }), {
      clientX: 160, clientY: 500, pointerId: 2, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
    }));
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('.voice-hold-hud')).not.toBeNull();

    const holdRec = instances[1];
    holdRec.onstart?.();
    holdRec.onresult?.({
      results: {
        length: 1,
        0: { 0: { transcript: '按住说话成功出字' }, isFinal: false },
      },
    });
    holdRec.onend?.();

    fireEvent(window, Object.assign(new Event('pointerup', { bubbles: true, cancelable: true }), {
      clientX: 160, clientY: 500, pointerId: 2, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
    }));
    await vi.advanceTimersByTimeAsync(300);
    expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
      text: '按住说话成功出字',
    }));
  });

  it('keeps primed hold alive across 50ms pending lostpointercapture(buttons=0), adopts same recognizer at 175ms, and still cancels cleanly on window pointerup/cancel', async () => {
    stubMicPermissionState(async () => ({ state: 'granted', addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    render(
      <SessionControls
        ws={ws}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );
    await vi.advanceTimersByTimeAsync(0);

    const input = document.querySelector('.controls-input') as HTMLElement;

    // 1. Prime -> onstart -> 50ms pending lostpointercapture(buttons=0) MUST NOT abort; 175ms adopts same instance and sends
    inUserGesture = true;
    fireEvent(input, Object.assign(new Event('pointerdown', { bubbles: true, cancelable: true }), {
      clientX: 160, clientY: 500, pointerId: 10, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
    }));
    inUserGesture = false;
    expect(instances).toHaveLength(1);
    const rec1 = instances[0];
    rec1.onstart?.();

    await vi.advanceTimersByTimeAsync(50);
    fireEvent(input, Object.assign(new Event('lostpointercapture', { bubbles: true, cancelable: true }), {
      clientX: 160, clientY: 500, pointerId: 10, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
    }));
    expect(rec1.abort).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(300); // 50 + 300 = 350ms
    expect(instances).toHaveLength(1);
    expect(rec1.abort).not.toHaveBeenCalled();
    expect(document.querySelector('.voice-hold-hud')).not.toBeNull();

    rec1.onresult?.({
      results: {
        length: 1,
        0: { 0: { transcript: '预热期内丢捕获仍出字' }, isFinal: true },
      },
    });
    fireEvent(window, Object.assign(new Event('pointerup', { bubbles: true, cancelable: true }), {
      clientX: 160, clientY: 500, pointerId: 10, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
    }));
    await vi.advanceTimersByTimeAsync(0);
    expect(rec1.stop).toHaveBeenCalledTimes(1);
    rec1.onend?.();
    await vi.advanceTimersByTimeAsync(300);
    expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
      text: '预热期内丢捕获仍出字',
    }));

    // 2. Pending lostpointercapture at 50ms + window pointerup/cancel at 70ms silently aborts prime & focuses composer
    for (const [idx, endType] of (['pointerup', 'pointercancel'] as const).entries()) {
      const pid = 11 + idx;
      input.blur();
      fireEvent.blur(input);
      await vi.advanceTimersByTimeAsync(0);
      expect(input.getAttribute('contenteditable')).toBe('false');

      const beforeLen = instances.length;
      fireEvent(input, Object.assign(new Event('pointerdown', { bubbles: true, cancelable: true }), {
        clientX: 160, clientY: 500, pointerId: pid, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
      }));
      expect(instances).toHaveLength(beforeLen + 1);
      const rec = instances[beforeLen];
      await vi.advanceTimersByTimeAsync(50);
      fireEvent(input, Object.assign(new Event('lostpointercapture', { bubbles: true, cancelable: true }), {
        clientX: 160, clientY: 500, pointerId: pid, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
      }));
      expect(rec.abort).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(20);
      fireEvent(window, Object.assign(new Event(endType, { bubbles: true, cancelable: true }), {
        clientX: 160, clientY: 500, pointerId: pid, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
      }));
      await vi.advanceTimersByTimeAsync(0);
      expect(rec.abort).toHaveBeenCalledTimes(1);
      expect(document.querySelector('.voice-hold-hud')).toBeNull();
      expect(input.getAttribute('contenteditable')).toBe('true');
      expect(document.activeElement).toBe(input);
    }
  });

  it('leaves VoiceOverlay editable (not stuck listening) when primed capture ends with transcript before startListening adopts', async () => {
    const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    render(
      <SessionControls
        ws={ws}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );

    const micBtn = document.querySelector('.btn-voice-embedded') as HTMLButtonElement;
    // Simulate synchronous onstart + interim result + onend happening inside rec.start() before VoiceOverlay useEffect runs
    inUserGesture = true;
    fireEvent.pointerDown(micBtn, { pointerId: 21, button: 0, pointerType: 'touch', isPrimary: true });
    fireEvent.pointerUp(micBtn, { pointerId: 21, button: 0, pointerType: 'touch', isPrimary: true });
    inUserGesture = false;
    expect(instances).toHaveLength(1);
    const rec = instances[0];
    rec.onstart?.();
    rec.onresult?.({
      results: {
        length: 1,
        0: { 0: { transcript: '预热提前结束仍可编辑' }, isFinal: false },
      },
    });
    rec.onend?.();

    await vi.advanceTimersByTimeAsync(0);

    const textarea = document.querySelector('.voice-overlay-text') as HTMLTextAreaElement;
    expect(textarea).not.toBeNull();
    expect(textarea.value).toBe('预热提前结束仍可编辑');
    expect(textarea.readOnly).toBe(false);
    expect(document.querySelector('.voice-overlay-mic-active')).toBeNull();
  });

  it('transitions hold HUD cleanly to voice.no_speech (never stuck on recognizing) on empty primed end and mid-hold onend', async () => {
    stubMicPermissionState(async () => ({ state: 'granted', addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    render(
      <SessionControls
        ws={ws}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );
    await vi.advanceTimersByTimeAsync(0);

    const input = document.querySelector('.controls-input') as HTMLElement;

    // 1. Primed recognition starts & ends cleanly with no speech BEFORE 175ms timer: must not restart outside gesture or freeze in recognizing
    inUserGesture = true;
    fireEvent(input, Object.assign(new Event('pointerdown', { bubbles: true, cancelable: true }), {
      clientX: 160, clientY: 500, pointerId: 30, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
    }));
    inUserGesture = false;
    expect(instances).toHaveLength(1);
    instances[0].onstart?.();
    instances[0].onend?.();

    await vi.advanceTimersByTimeAsync(350);
    expect(instances).toHaveLength(1);
    const hud1 = document.querySelector('.voice-hold-hud') as HTMLElement;
    expect(hud1).not.toBeNull();
    expect(hud1.getAttribute('data-phase')).toBe('ended');
    expect(hud1.textContent).toContain('voice.no_speech');
    expect(hud1.textContent).not.toContain('voice.recognizing');
    expect(hud1.textContent).not.toContain('voice.buffering_hint');
    fireEvent(window, Object.assign(new Event('pointerup', { bubbles: true, cancelable: true }), {
      clientX: 160, clientY: 500, pointerId: 30, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
    }));
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('.voice-hold-hud')).toBeNull();
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();

    // 2. Active hold gets onstart -> shows ambient wave + voice.listening -> iOS WebKit silent onend -> switches to ended cleanly
    inUserGesture = true;
    fireEvent(input, Object.assign(new Event('pointerdown', { bubbles: true, cancelable: true }), {
      clientX: 160, clientY: 500, pointerId: 31, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
    }));
    inUserGesture = false;
    await vi.advanceTimersByTimeAsync(350);
    expect(instances).toHaveLength(2);
    const rec2 = instances[1];
    const hud2 = document.querySelector('.voice-hold-hud') as HTMLElement;
    expect(hud2.getAttribute('data-phase')).toBe('starting');
    rec2.onstart?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(hud2.getAttribute('data-phase')).toBe('recording');
    expect(hud2.querySelector('.voice-hold-hud-waveform.is-ambient-wave')).not.toBeNull();

    rec2.onerror?.({ error: 'no-speech' });
    rec2.onend?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(hud2.getAttribute('data-phase')).toBe('ended');
    expect(hud2.textContent).toContain('voice.no_speech');
    expect(hud2.querySelector('.voice-hold-hud-waveform.is-ambient-wave')).toBeNull();
    expect(hud2.querySelector('.voice-hold-hud-waveform.is-ended')).not.toBeNull();

    fireEvent(window, Object.assign(new Event('pointerup', { bubbles: true, cancelable: true }), {
      clientX: 160, clientY: 500, pointerId: 31, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
    }));
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('.voice-hold-hud')).toBeNull();
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
  });

  it('keeps standalone VoiceOverlay in voice.starting until onstart/onaudiostart confirms and promotes on late onstart', async () => {
    const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    render(
      <SessionControls
        ws={ws}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );

    const micBtn = document.querySelector('.btn-voice-embedded') as HTMLButtonElement;
    inUserGesture = true;
    fireEvent.pointerDown(micBtn, { pointerId: 40, button: 0, pointerType: 'touch', isPrimary: true });
    fireEvent.pointerUp(micBtn, { pointerId: 40, button: 0, pointerType: 'touch', isPrimary: true });
    inUserGesture = false;
    await vi.advanceTimersByTimeAsync(0);

    expect(instances).toHaveLength(1);
    expect(instances[0].start).toHaveBeenCalledTimes(1);
    expect(VoiceInput.isListening()).toBe(false);

    const status = document.querySelector('.voice-overlay-status [role="status"]') as HTMLElement;
    const dot = document.querySelector('.voice-status-dot') as HTMLElement;
    const overlayMic = document.querySelector('.voice-overlay-mic') as HTMLButtonElement;
    const ta = document.querySelector('.voice-overlay-text') as HTMLTextAreaElement;
    expect(status.textContent).toBe('voice.starting');
    expect(dot.classList.contains('voice-status-dot-active')).toBe(false);
    expect(overlayMic.classList.contains('voice-overlay-mic-active')).toBe(false);
    expect(ta.readOnly).toBe(true);

    // Late onstart confirms capture and activates listening + mic UI
    instances[0].onstart?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(VoiceInput.isListening()).toBe(true);
    expect(status.textContent).toBe('voice.listening');
    expect(dot.classList.contains('voice-status-dot-active')).toBe(true);
    expect(overlayMic.classList.contains('voice-overlay-mic-active')).toBe(true);

    instances[0].onresult?.({
      results: { length: 1, 0: { 0: { transcript: 'delayed confirm ok' }, isFinal: false } },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(status.textContent).toBe('voice.recognizing');
    expect(ta.value).toBe('delayed confirm ok');
  });

  it('exits voice.starting cleanly to editable error state on unconfirmed onend or async not-allowed and supports Retry', async () => {
    const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    render(
      <SessionControls
        ws={ws}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );

    const micBtn = document.querySelector('.btn-voice-embedded') as HTMLButtonElement;
    inUserGesture = true;
    fireEvent.pointerDown(micBtn, { pointerId: 41, button: 0, pointerType: 'touch', isPrimary: true });
    fireEvent.pointerUp(micBtn, { pointerId: 41, button: 0, pointerType: 'touch', isPrimary: true });
    inUserGesture = false;
    await vi.advanceTimersByTimeAsync(0);

    const status = document.querySelector('.voice-overlay-status [role="status"]') as HTMLElement;
    const ta = document.querySelector('.voice-overlay-text') as HTMLTextAreaElement;
    expect(status.textContent).toBe('voice.starting');
    expect(ta.readOnly).toBe(true);

    // 1. Unconfirmed onend (rec ends before onstart ever fires)
    instances[0].onend?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(VoiceInput.isListening()).toBe(false);
    expect(status.textContent).toBe('voice.ready');
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('voice.mic_permission_failed');
    expect(ta.readOnly).toBe(false);

    // 2. Retry starts a new session, async not-allowed while pending starting clears starting and restores editing
    const retryBtn = document.querySelector('.voice-overlay-retry') as HTMLButtonElement;
    inUserGesture = true;
    fireEvent.click(retryBtn);
    inUserGesture = false;
    await vi.advanceTimersByTimeAsync(0);
    expect(instances).toHaveLength(2);
    expect(status.textContent).toBe('voice.starting');
    expect(ta.readOnly).toBe(true);

    instances[1].onerror?.({ error: 'not-allowed' });
    await vi.advanceTimersByTimeAsync(0);
    expect(VoiceInput.isListening()).toBe(false);
    expect(status.textContent).toBe('voice.ready');
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('voice.mic_permission_failed');
    expect(ta.readOnly).toBe(false);
    expect(instances[1].stop).toHaveBeenCalledTimes(1);
    instances[1].onend?.();
    await vi.advanceTimersByTimeAsync(0);
  });

  it('cancels pending voice.starting via mic stop or close and blocks late stale onstart/onresult', async () => {
    const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    render(
      <SessionControls
        ws={ws}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );

    const micBtn = document.querySelector('.btn-voice-embedded') as HTMLButtonElement;
    inUserGesture = true;
    fireEvent.pointerDown(micBtn, { pointerId: 42, button: 0, pointerType: 'touch', isPrimary: true });
    fireEvent.pointerUp(micBtn, { pointerId: 42, button: 0, pointerType: 'touch', isPrimary: true });
    inUserGesture = false;
    await vi.advanceTimersByTimeAsync(0);

    const status = document.querySelector('.voice-overlay-status [role="status"]') as HTMLElement;
    const overlayMic = document.querySelector('.voice-overlay-mic') as HTMLButtonElement;
    const ta = document.querySelector('.voice-overlay-text') as HTMLTextAreaElement;
    expect(status.textContent).toBe('voice.starting');

    // 1. Tap overlay mic button while in pending voice.starting to cancel and edit manually
    fireEvent.click(overlayMic);
    await vi.advanceTimersByTimeAsync(0);
    expect(instances[0].stop).toHaveBeenCalledTimes(1);
    expect(status.textContent).toBe('voice.ready');
    expect(ta.readOnly).toBe(false);

    // Late callbacks on cancelled instance (before/after onend) cannot revive listening or clobber text
    instances[0].onstart?.();
    instances[0].onresult?.({
      results: { length: 1, 0: { 0: { transcript: 'stale ghost text' }, isFinal: true } },
    });
    instances[0].onend?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(VoiceInput.isListening()).toBe(false);
    expect(status.textContent).toBe('voice.ready');
    expect(ta.value).toBe('');

    // 2. Restart -> still pending starting -> Close overlay -> late callbacks are fenced
    inUserGesture = true;
    fireEvent.click(overlayMic);
    inUserGesture = false;
    await vi.advanceTimersByTimeAsync(0);
    expect(instances).toHaveLength(2);
    expect(status.textContent).toBe('voice.starting');

    const closeBtn = document.querySelector('.voice-overlay-close') as HTMLButtonElement;
    fireEvent.click(closeBtn);
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('.voice-overlay')).toBeNull();
    expect(instances[1].stop).toHaveBeenCalledTimes(1);

    instances[1].onstart?.();
    instances[1].onresult?.({
      results: { length: 1, 0: { 0: { transcript: 'after close ghost' }, isFinal: true } },
    });
    instances[1].onend?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(VoiceInput.isListening()).toBe(false);
  });

  it('recovers primed mobile Web hold-to-talk stuck at voice.starting when WebKit never emits onstart/onerror/onend and allows immediate retry', async () => {
    stubMicPermissionState(async () => ({ state: 'granted', addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    render(
      <SessionControls
        ws={ws}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );
    await vi.advanceTimersByTimeAsync(0);

    const input = document.querySelector('.controls-input') as HTMLElement;
    const ev1Down = new Event('pointerdown', { bubbles: true, cancelable: true });
    Object.assign(ev1Down, { clientX: 180, clientY: 500, pointerId: 10, button: 0, pointerType: 'touch', isPrimary: true });
    inUserGesture = true;
    fireEvent(input, ev1Down);
    inUserGesture = false;
    expect(instances).toHaveLength(1);

    // Hold 175ms enters HUD in 'starting' phase waiting for WebKit onstart/onaudiostart
    await vi.advanceTimersByTimeAsync(350);
    const hud = document.querySelector('.voice-hold-hud') as HTMLElement;
    expect(hud).not.toBeNull();
    expect(hud.getAttribute('data-phase')).toBe('starting');

    // WebKit never emits onstart/onaudiostart/onerror/onend -> bounded confirm timeout recovers cleanly
    await vi.advanceTimersByTimeAsync(VoiceInput.WEB_START_CONFIRM_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(0);
    expect(instances[0].abort).toHaveBeenCalled();
    expect(document.querySelector('.voice-hold-hud')).toBeNull();
    expect(document.querySelector('.voice-hold-error-banner')?.textContent).toContain('Speech recognition timed out');
    expect(VoiceInput.isListening()).toBe(false);
    expect(input.getAttribute('contenteditable')).toBe('true');

    // Release stuck finger & blur back to voice-ready -> second hold starts and sends speech cleanly
    const ev1Up = new Event('pointerup', { bubbles: true, cancelable: true });
    Object.assign(ev1Up, { clientX: 180, clientY: 500, pointerId: 10, button: 0, pointerType: 'touch', isPrimary: true });
    fireEvent(window, ev1Up);
    input.blur();
    fireEvent.blur(input);
    await vi.advanceTimersByTimeAsync(0);

    const ev2Down = new Event('pointerdown', { bubbles: true, cancelable: true });
    Object.assign(ev2Down, { clientX: 180, clientY: 500, pointerId: 11, button: 0, pointerType: 'touch', isPrimary: true });
    inUserGesture = true;
    fireEvent(input, ev2Down);
    inUserGesture = false;
    expect(instances).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(350);

    const hud2 = document.querySelector('.voice-hold-hud') as HTMLElement;
    expect(hud2.getAttribute('data-phase')).toBe('starting');
    instances[1].onstart?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(hud2.getAttribute('data-phase')).toBe('recording');
    instances[1].onresult?.({
      results: { length: 1, 0: { 0: { transcript: 'recovered second attempt' }, isFinal: true } },
    });
    const ev2Up = new Event('pointerup', { bubbles: true, cancelable: true });
    Object.assign(ev2Up, { clientX: 180, clientY: 500, pointerId: 11, button: 0, pointerType: 'touch', isPrimary: true });
    fireEvent(window, ev2Up);
    instances[1].onend?.();
    await vi.advanceTimersByTimeAsync(300);
    expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
      text: 'recovered second attempt',
    }));
  });

  it('integrates real SessionControls + real VoiceInput on Capacitor native: primes prewarmed t=0 capture without audio pause or haptic on short taps, adopts hold without restart + pauses audio, and refreshes prewarm on visibilitychange', async () => {
    for (const key of Object.keys(nativeListeners)) delete nativeListeners[key];
    nativeBridge.available.mockReset().mockResolvedValue({ available: true });
    nativeBridge.checkPermissions.mockReset().mockResolvedValue({ speechRecognition: 'granted' });
    nativeBridge.requestPermissions.mockReset().mockResolvedValue({ speechRecognition: 'granted' });
    nativeBridge.start.mockReset().mockResolvedValue(undefined);
    nativeBridge.stop.mockReset().mockResolvedValue(undefined);
    nativeBridge.prewarm.mockReset().mockResolvedValue(undefined);
    nativeBridge.performHaptic.mockReset().mockResolvedValue(undefined);
    nativeBridge.addListener.mockReset().mockImplementation(async (eventName: string, handler: (data: any) => void) => {
      nativeListeners[eventName] = handler;
      return { remove: async () => { if (nativeListeners[eventName] === handler) delete nativeListeners[eventName]; } };
    });

    const origCap = (globalThis as any).Capacitor;
    (globalThis as any).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      isPluginAvailable: () => true,
    };

    const audio = document.createElement('audio');
    const audioPause = vi.fn();
    Object.defineProperty(audio, 'paused', { value: false, configurable: true });
    audio.pause = audioPause;
    document.body.appendChild(audio);

    try {
      const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
      render(
        <SessionControls
          ws={ws}
          activeSession={makeSession()}
          quickData={makeQuickData()}
          sessions={[]}
          subSessions={[]}
          serverId="srv-1"
        />,
      );

      // Mount triggered passive prewarm without prompting permissions
      await vi.advanceTimersByTimeAsync(0);
      expect(nativeBridge.checkPermissions).toHaveBeenCalledTimes(1);
      expect(nativeBridge.requestPermissions).not.toHaveBeenCalled();

      // visibilitychange to visible after TTL refreshes passive prewarm
      await vi.advanceTimersByTimeAsync(16_000);
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
      expect(nativeBridge.checkPermissions).toHaveBeenCalledTimes(2);

      const input = document.querySelector('.controls-input') as HTMLElement;

      // 1. Short tap (<145ms): prewarmed native starts at t=0 with silent checkPermissions (never requestPermissions), zero DOM audio pause, and zero haptic;
      //    releasing early silently stops capture and focuses composer immediately
      fireEvent(input, Object.assign(new Event('pointerdown', { bubbles: true, cancelable: true }), {
        clientX: 160, clientY: 500, pointerId: 21, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
      }));
      await vi.advanceTimersByTimeAsync(0);
      expect(nativeBridge.start).toHaveBeenCalledTimes(1);
      expect(nativeBridge.checkPermissions).toHaveBeenCalledTimes(3);
      expect(nativeBridge.requestPermissions).not.toHaveBeenCalled();
      expect(audioPause).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(50);
      fireEvent(window, Object.assign(new Event('pointerup', { bubbles: true, cancelable: true }), {
        clientX: 160, clientY: 500, pointerId: 21, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
      }));
      await vi.advanceTimersByTimeAsync(0);
      expect(nativeBridge.start).toHaveBeenCalledTimes(1);
      expect(nativeBridge.stop).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(input);
      expect(input.getAttribute('contenteditable')).toBe('true');
      expect(audioPause).not.toHaveBeenCalled();
      expect(nativeBridge.performHaptic).not.toHaveBeenCalled();

      // Blur back to unfocused voice-ready
      input.blur();
      fireEvent.blur(input);
      await vi.advanceTimersByTimeAsync(0);

      // 2. Hold past 175ms: starts native capture once at t=0, adopts at 175ms without restarting, triggers performHaptic, pauses audio, shows HUD in 'recording', and release sends!
      fireEvent(input, Object.assign(new Event('pointerdown', { bubbles: true, cancelable: true }), {
        clientX: 160, clientY: 500, pointerId: 22, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
      }));
      await vi.advanceTimersByTimeAsync(0);
      expect(nativeBridge.start).toHaveBeenCalledTimes(2);
      expect(audioPause).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(350);
      await vi.advanceTimersByTimeAsync(0);
      expect(nativeBridge.start).toHaveBeenCalledTimes(2);
      nativeListeners.listeningState?.({ status: 'started' });
      nativeListeners.partialResults?.({ matches: ['安卓秒录'], isFinal: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(nativeBridge.performHaptic).toHaveBeenCalledTimes(1);
      expect(audioPause).toHaveBeenCalledTimes(1);

      const hud = document.querySelector('.voice-hold-hud') as HTMLElement;
      expect(hud).not.toBeNull();
      expect(hud.getAttribute('data-phase')).toBe('recording');
      expect(hud.querySelector('.voice-hold-hud-transcript')?.textContent).toContain('安卓秒录');

      nativeListeners.partialResults?.({ matches: ['安卓秒录完成'], isFinal: true });
      fireEvent(window, Object.assign(new Event('pointerup', { bubbles: true, cancelable: true }), {
        clientX: 160, clientY: 500, pointerId: 22, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
      }));
      await vi.advanceTimersByTimeAsync(300);
      expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
        text: '安卓秒录完成',
      }));
      expect(nativeBridge.performHaptic).toHaveBeenCalledWith({ style: 'medium' });
      expect(nativeBridge.performHaptic).toHaveBeenCalledWith({ style: 'success' });
    } finally {
      audio.remove();
      (globalThis as any).Capacitor = origCap;
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    }
  });

  it('triggers iOS native Taptic Engine haptics across hold, left/right zone slides without jitter, send, edit, and cancel, while degrading cleanly on legacy native rejection', async () => {
    for (const key of Object.keys(nativeListeners)) delete nativeListeners[key];
    nativeBridge.available.mockReset().mockResolvedValue({ available: true });
    nativeBridge.checkPermissions.mockReset().mockResolvedValue({ speechRecognition: 'granted' });
    nativeBridge.requestPermissions.mockReset().mockResolvedValue({ speechRecognition: 'granted' });
    nativeBridge.start.mockReset().mockResolvedValue(undefined);
    nativeBridge.stop.mockReset().mockResolvedValue(undefined);
    nativeBridge.prewarm.mockReset().mockResolvedValue(undefined);
    nativeBridge.performHaptic.mockReset().mockResolvedValue(undefined);
    nativeBridge.addListener.mockReset().mockImplementation(async (eventName: string, handler: (data: any) => void) => {
      nativeListeners[eventName] = handler;
      return { remove: async () => { if (nativeListeners[eventName] === handler) delete nativeListeners[eventName]; } };
    });

    const origCap = (globalThis as any).Capacitor;
    VoiceInput.setVoiceRecognitionEngine('builtin');
    (globalThis as any).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      isPluginAvailable: () => true,
    };

    try {
      const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
      const renderControls = () => render(
        <SessionControls
          ws={ws}
          activeSession={makeSession()}
          quickData={makeQuickData()}
          sessions={[]}
          subSessions={[]}
          serverId="srv-1"
        />,
      );
      const view1 = renderControls();
      await vi.advanceTimersByTimeAsync(0);
      let input = document.querySelector('.controls-input') as HTMLElement;

      // 1. Short tap never triggers haptic
      fireEvent(input, Object.assign(new Event('pointerdown', { bubbles: true, cancelable: true }), {
        clientX: 180, clientY: 500, pointerId: 31, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
      }));
      await vi.advanceTimersByTimeAsync(40);
      fireEvent(window, Object.assign(new Event('pointerup', { bubbles: true, cancelable: true }), {
        clientX: 180, clientY: 500, pointerId: 31, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
      }));
      await vi.advanceTimersByTimeAsync(0);
      expect(nativeBridge.performHaptic).not.toHaveBeenCalled();

      input.blur();
      fireEvent.blur(input);
      await vi.advanceTimersByTimeAsync(0);

      // 2. Hold -> slide left (cancel) -> move within cancel (no extra haptic) -> slide center (send) -> slide right (edit) -> release edit -> light
      fireEvent(input, Object.assign(new Event('pointerdown', { bubbles: true, cancelable: true }), {
        clientX: 180, clientY: 500, pointerId: 32, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
      }));
      await vi.advanceTimersByTimeAsync(350);
      await vi.advanceTimersByTimeAsync(0);
      nativeListeners.listeningState?.({ status: 'started' });
      nativeListeners.partialResults?.({ matches: ['iOS震动测试'], isFinal: true });
      await vi.advanceTimersByTimeAsync(0);

      fireEvent(window, Object.assign(new Event('pointermove', { bubbles: true, cancelable: true }), {
        clientX: 90, clientY: 500, pointerId: 32, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
      }));
      // Repeated moves inside cancel zone must NOT jitter
      fireEvent(window, Object.assign(new Event('pointermove', { bubbles: true, cancelable: true }), {
        clientX: 80, clientY: 500, pointerId: 32, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
      }));
      fireEvent(window, Object.assign(new Event('pointermove', { bubbles: true, cancelable: true }), {
        clientX: 180, clientY: 500, pointerId: 32, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
      }));
      fireEvent(window, Object.assign(new Event('pointermove', { bubbles: true, cancelable: true }), {
        clientX: 280, clientY: 500, pointerId: 32, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
      }));
      fireEvent(window, Object.assign(new Event('pointerup', { bubbles: true, cancelable: true }), {
        clientX: 280, clientY: 500, pointerId: 32, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
      }));
      await vi.advanceTimersByTimeAsync(50);

      expect(nativeBridge.performHaptic.mock.calls).toEqual([
        [{ style: 'medium' }],
        [{ style: 'selection' }],
        [{ style: 'selection' }],
        [{ style: 'selection' }],
        [{ style: 'light' }],
      ]);
      view1.unmount();

      // 3. Re-mount fresh composer & test left-slide cancel -> warning + legacy rejection resilience
      nativeBridge.performHaptic.mockClear().mockRejectedValue(new Error('UNIMPLEMENTED'));
      const view2 = renderControls();
      await vi.advanceTimersByTimeAsync(0);
      input = document.querySelector('.controls-input') as HTMLElement;

      fireEvent(input, Object.assign(new Event('pointerdown', { bubbles: true, cancelable: true }), {
        clientX: 180, clientY: 500, pointerId: 33, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
      }));
      await vi.advanceTimersByTimeAsync(350);
      await vi.advanceTimersByTimeAsync(0);
      nativeListeners.listeningState?.({ status: 'started' });
      nativeListeners.partialResults?.({ matches: ['取消句子'], isFinal: false });
      await vi.advanceTimersByTimeAsync(0);

      fireEvent(window, Object.assign(new Event('pointermove', { bubbles: true, cancelable: true }), {
        clientX: 90, clientY: 500, pointerId: 33, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
      }));
      fireEvent(window, Object.assign(new Event('pointerup', { bubbles: true, cancelable: true }), {
        clientX: 90, clientY: 500, pointerId: 33, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
      }));
      await vi.advanceTimersByTimeAsync(50);

      expect(nativeBridge.performHaptic.mock.calls).toEqual([
        [{ style: 'medium' }],
        [{ style: 'selection' }],
        [{ style: 'warning' }],
      ]);
      expect(ws.sendSessionCommand).not.toHaveBeenCalled();
      view2.unmount();
    } finally {
      (globalThis as any).Capacitor = origCap;
    }
  });

  it.each(['ios', 'android'] as const)(
    'routes speech via system SpeechRecognition while still firing StreamingSpeech haptics on %s when imcodes_voice_engine=system',
    async (platform) => {
      for (const key of Object.keys(nativeListeners)) delete nativeListeners[key];
      for (const key of Object.keys(systemSpeechListeners)) delete systemSpeechListeners[key];
      nativeBridge.available.mockReset().mockResolvedValue({ available: true });
      nativeBridge.checkPermissions.mockReset().mockResolvedValue({ speechRecognition: 'granted' });
      nativeBridge.requestPermissions.mockReset().mockResolvedValue({ speechRecognition: 'granted' });
      nativeBridge.start.mockReset().mockResolvedValue(undefined);
      nativeBridge.stop.mockReset().mockResolvedValue(undefined);
      nativeBridge.prewarm.mockReset().mockResolvedValue(undefined);
      nativeBridge.performHaptic.mockReset().mockResolvedValue(undefined);
      nativeBridge.addListener.mockReset().mockImplementation(async (eventName: string, handler: (data: any) => void) => {
        nativeListeners[eventName] = handler;
        return { remove: async () => { if (nativeListeners[eventName] === handler) delete nativeListeners[eventName]; } };
      });

      systemSpeechBridge.available.mockReset().mockResolvedValue({ available: true });
      systemSpeechBridge.checkPermissions.mockReset().mockResolvedValue({ speechRecognition: 'granted' });
      systemSpeechBridge.requestPermissions.mockReset().mockResolvedValue({ speechRecognition: 'granted' });
      systemSpeechBridge.start.mockReset().mockResolvedValue(undefined);
      systemSpeechBridge.stop.mockReset().mockResolvedValue(undefined);
      systemSpeechBridge.addListener.mockReset().mockImplementation(async (eventName: string, handler: (data: any) => void) => {
        systemSpeechListeners[eventName] = handler;
        return { remove: async () => { if (systemSpeechListeners[eventName] === handler) delete systemSpeechListeners[eventName]; } };
      });

      const vibrateSpy = vi.fn(() => true);
      const origVibrate = navigator.vibrate;
      Object.defineProperty(navigator, 'vibrate', { value: vibrateSpy, configurable: true });
      const origCap = (globalThis as any).Capacitor;
      (globalThis as any).Capacitor = {
        isNativePlatform: () => true,
        getPlatform: () => platform,
        isPluginAvailable: (name: string) => name === 'StreamingSpeech',
      };
      VoiceInput.setVoiceRecognitionEngine('system');

      try {
        const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
        const view = render(
          <SessionControls
            ws={ws}
            activeSession={makeSession()}
            quickData={makeQuickData()}
            sessions={[]}
            subSessions={[]}
            serverId="srv-1"
          />,
        );
        await vi.advanceTimersByTimeAsync(0);
        const input = document.querySelector('.controls-input') as HTMLElement;

        // Hold -> slide right (edit) -> slide back center -> release send
        fireEvent(input, Object.assign(new Event('pointerdown', { bubbles: true, cancelable: true }), {
          clientX: 180, clientY: 500, pointerId: 41, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
        }));
        await vi.advanceTimersByTimeAsync(350);
        await vi.advanceTimersByTimeAsync(0);
        expect(systemSpeechBridge.start).toHaveBeenCalledTimes(1);
        expect(nativeBridge.start).not.toHaveBeenCalled();

        systemSpeechListeners.listeningState?.({ status: 'started' });
        systemSpeechListeners.partialResults?.({ matches: ['system voice haptics'], isFinal: true });
        await vi.advanceTimersByTimeAsync(0);

        fireEvent(window, Object.assign(new Event('pointermove', { bubbles: true, cancelable: true }), {
          clientX: 280, clientY: 500, pointerId: 41, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
        }));
        fireEvent(window, Object.assign(new Event('pointermove', { bubbles: true, cancelable: true }), {
          clientX: 180, clientY: 500, pointerId: 41, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
        }));
        fireEvent(window, Object.assign(new Event('pointerup', { bubbles: true, cancelable: true }), {
          clientX: 180, clientY: 500, pointerId: 41, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
        }));
        await vi.advanceTimersByTimeAsync(350);

        expect(systemSpeechBridge.stop).toHaveBeenCalled();
        expect(nativeBridge.stop).not.toHaveBeenCalled();
        expect(ws.sendSessionCommand).toHaveBeenCalled();
        expect(nativeBridge.performHaptic.mock.calls).toEqual([
          [{ style: 'medium' }],
          [{ style: 'selection' }],
          [{ style: 'selection' }],
          [{ style: 'success' }],
        ]);
        expect(vibrateSpy).not.toHaveBeenCalled();
        view.unmount();
      } finally {
        localStorage.clear();
        (globalThis as any).Capacitor = origCap;
        Object.defineProperty(navigator, 'vibrate', { value: origVibrate, configurable: true });
      }
    },
  );

  it('counterexample (P0 #2 continuous foreground TTL): keeps first hold past 300s at t=0 via background prewarm refresh without sacrificing a hold, while short-tap cancel stays clean', async () => {
    for (const key of Object.keys(nativeListeners)) delete nativeListeners[key];
    nativeBridge.available.mockReset().mockResolvedValue({ available: true });
    nativeBridge.checkPermissions.mockReset().mockResolvedValue({ speechRecognition: 'granted' });
    nativeBridge.requestPermissions.mockReset().mockResolvedValue({ speechRecognition: 'granted' });
    nativeBridge.start.mockReset().mockResolvedValue(undefined);
    nativeBridge.stop.mockReset().mockResolvedValue(undefined);
    nativeBridge.prewarm.mockReset().mockResolvedValue(undefined);
    nativeBridge.performHaptic.mockReset().mockResolvedValue(undefined);
    nativeBridge.addListener.mockReset().mockImplementation(async (eventName: string, handler: (data: any) => void) => {
      nativeListeners[eventName] = handler;
      return { remove: async () => { if (nativeListeners[eventName] === handler) delete nativeListeners[eventName]; } };
    });

    const origCap = (globalThis as any).Capacitor;
    VoiceInput.setVoiceRecognitionEngine('builtin');
    (globalThis as any).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      isPluginAvailable: () => true,
    };
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });

    try {
      const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
      render(
        <SessionControls
          ws={ws}
          activeSession={makeSession()}
          quickData={makeQuickData()}
          sessions={[]}
          subSessions={[]}
          serverId="srv-1"
        />,
      );

      await vi.advanceTimersByTimeAsync(0);
      expect(nativeBridge.checkPermissions).toHaveBeenCalledTimes(1);

      // Stay continuously in foreground past 300s TTL WITHOUT firing visibilitychange:
      // 240s background refresh keeps permission cache valid before 300s expires.
      await vi.advanceTimersByTimeAsync(240_000);
      expect(nativeBridge.checkPermissions).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(70_000); // 310s total elapsed

      const input = document.querySelector('.controls-input') as HTMLElement;
      expect(VoiceInput.needsPointerDownGesturePrime()).toBe(true);

      // 1. Short tap cancels cleanly without haptic
      fireEvent(input, Object.assign(new Event('pointerdown', { bubbles: true, cancelable: true }), {
        clientX: 160, clientY: 500, pointerId: 51, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
      }));
      await vi.advanceTimersByTimeAsync(0);
      expect(nativeBridge.start).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(40);
      fireEvent(window, Object.assign(new Event('pointerup', { bubbles: true, cancelable: true }), {
        clientX: 160, clientY: 500, pointerId: 51, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
      }));
      await vi.advanceTimersByTimeAsync(0);
      expect(nativeBridge.stop).toHaveBeenCalledTimes(1);
      expect(nativeBridge.performHaptic).not.toHaveBeenCalled();

      input.blur();
      fireEvent.blur(input);
      await vi.advanceTimersByTimeAsync(0);

      // 2. First hold after 310s foreground starts at t=0 immediately without sacrificing a hold, adopts at 175ms, and sends!
      fireEvent(input, Object.assign(new Event('pointerdown', { bubbles: true, cancelable: true }), {
        clientX: 160, clientY: 500, pointerId: 52, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
      }));
      await vi.advanceTimersByTimeAsync(0);
      expect(nativeBridge.start).toHaveBeenCalledTimes(2);
      nativeListeners.listeningState?.({ status: 'started' });
      nativeListeners.partialResults?.({ matches: ['长前台首字'] });
      await vi.advanceTimersByTimeAsync(350);
      await vi.advanceTimersByTimeAsync(0);
      expect(nativeBridge.start).toHaveBeenCalledTimes(2);
      nativeListeners.partialResults?.({ matches: ['长前台首字不断'], isFinal: true });
      fireEvent(window, Object.assign(new Event('pointerup', { bubbles: true, cancelable: true }), {
        clientX: 160, clientY: 500, pointerId: 52, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
      }));
      await vi.advanceTimersByTimeAsync(300);
      expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
        text: '长前台首字不断',
      }));
    } finally {
      (globalThis as any).Capacitor = origCap;
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    }
  });

  it('toggles real Web Speech inline dictation via compact embedded mic after typing, preserves middle/start cursor across stop and restart, and never opens VoiceOverlay', async () => {
    const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    render(
      <SessionControls
        ws={ws}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );

    const input = document.querySelector('.controls-input') as HTMLDivElement;
    input.focus();
    input.textContent = 'hello world';
    const sel = window.getSelection()!;
    const midRange = document.createRange();
    midRange.setStart(input.firstChild as Text, 5);
    midRange.collapse(true);
    sel.removeAllRanges();
    sel.addRange(midRange);
    fireEvent.input(input);

    const compactMic = document.querySelector('.btn-voice-embedded.btn-voice-embedded-compact') as HTMLButtonElement;
    expect(compactMic).not.toBeNull();
    expect(compactMic.getAttribute('data-voice-mode')).toBe('inline-compact');

    inUserGesture = true;
    fireEvent.pointerDown(compactMic, { pointerId: 10, button: 0, pointerType: 'touch', isPrimary: true });
    fireEvent.pointerUp(compactMic, { pointerId: 10, button: 0, pointerType: 'touch', isPrimary: true });
    inUserGesture = false;
    fireEvent.click(compactMic);
    await vi.advanceTimersByTimeAsync(0);

    expect(document.querySelector('.voice-overlay')).toBeNull();
    expect(instances).toHaveLength(1);
    expect(instances[0].start).toHaveBeenCalledTimes(1);
    expect(instances[0].startCallDepthInsideGesture).toBe(true);

    const rec1 = instances[0];
    rec1.onstart?.();
    rec1.onresult?.({
      results: {
        length: 1,
        0: { 0: { transcript: 'there' }, isFinal: false },
      },
    });
    expect(input.textContent).toBe('hello there world');

    // Stop via second tap, preserving spoken text and caret after segment
    fireEvent.pointerDown(compactMic, { pointerId: 11, button: 0, pointerType: 'touch', isPrimary: true });
    fireEvent.click(compactMic);
    await vi.advanceTimersByTimeAsync(0);
    rec1.onend?.();
    await vi.advanceTimersByTimeAsync(0);

    expect(compactMic.classList.contains('btn-voice-inline-active')).toBe(false);
    expect(input.textContent).toBe('hello there world');
    expect(window.getSelection()?.getRangeAt(0).startOffset).toBe(11);

    // Move caret to start (offset 0) and tap compact mic again to insert a second segment at index 0
    const startRange = document.createRange();
    startRange.setStart(input.firstChild as Text, 0);
    startRange.collapse(true);
    sel.removeAllRanges();
    sel.addRange(startRange);
    fireEvent(document, new Event('selectionchange'));

    inUserGesture = true;
    fireEvent.pointerDown(compactMic, { pointerId: 12, button: 0, pointerType: 'touch', isPrimary: true });
    fireEvent.pointerUp(compactMic, { pointerId: 12, button: 0, pointerType: 'touch', isPrimary: true });
    inUserGesture = false;
    fireEvent.click(compactMic);
    await vi.advanceTimersByTimeAsync(0);

    expect(instances).toHaveLength(2);
    expect(instances[1].startCallDepthInsideGesture).toBe(true);
    const rec2 = instances[1];
    rec2.onstart?.();
    rec2.onresult?.({
      results: {
        length: 1,
        0: { 0: { transcript: 'Hi,' }, isFinal: true },
      },
    });
    expect(input.textContent).toBe('Hi,hello there world');
  });

  it('prevents late draining Web Speech callbacks from overwriting manual edits, paste, or IME after Stop while still draining untouched stops', async () => {
    const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    render(
      <SessionControls
        ws={ws}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );

    const input = document.querySelector('.controls-input') as HTMLDivElement;
    const sel = window.getSelection()!;
    const setCaret = (offset: number) => {
      const node = input.firstChild as Text;
      const r = document.createRange();
      r.setStart(node, offset);
      r.collapse(true);
      sel.removeAllRanges();
      sel.addRange(r);
      fireEvent(document, new Event('selectionchange'));
    };

    // 1. Exact auditor counterexample: Stop -> type "!" -> late rec.onresult + onend MUST NOT overwrite "!"
    input.focus();
    input.textContent = 'hello world';
    setCaret(5);
    fireEvent.input(input);

    const compactMic = document.querySelector('.btn-voice-embedded.btn-voice-embedded-compact') as HTMLButtonElement;
    inUserGesture = true;
    fireEvent.pointerDown(compactMic, { pointerId: 20, button: 0, pointerType: 'touch', isPrimary: true });
    fireEvent.pointerUp(compactMic, { pointerId: 20, button: 0, pointerType: 'touch', isPrimary: true });
    inUserGesture = false;
    fireEvent.click(compactMic);
    await vi.advanceTimersByTimeAsync(0);

    const rec1 = instances[0];
    rec1.onstart?.();
    rec1.onresult?.({
      results: { length: 1, 0: { 0: { transcript: 'there' }, isFinal: false } },
    });
    expect(input.textContent).toBe('hello there world');

    // Stop without firing rec1.onend yet (draining)
    fireEvent.pointerDown(compactMic, { pointerId: 21, button: 0, pointerType: 'touch', isPrimary: true });
    fireEvent.click(compactMic);
    await vi.advanceTimersByTimeAsync(0);

    // User manually types "!" at end while still draining
    input.textContent = 'hello there world!';
    setCaret(18);
    fireEvent.input(input);

    // Late final result & onend arrive from rec1 -> must be ignored cleanly
    rec1.onresult?.({
      results: { length: 1, 0: { 0: { transcript: 'there friend' }, isFinal: true } },
    });
    rec1.onend?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(input.textContent).toBe('hello there world!');
    expect(sel.getRangeAt(0).startOffset).toBe(18);

    // 2. Sibling edit classes: paste and IME compositionstart during drain also invalidate draining
    fireEvent.click(compactMic);
    await vi.advanceTimersByTimeAsync(0);
    const rec2 = instances[1];
    rec2.onstart?.();
    rec2.onresult?.({
      results: { length: 1, 0: { 0: { transcript: 'ok' }, isFinal: false } },
    });
    expect(input.textContent).toBe('hello there world! ok');
    fireEvent.click(compactMic); // start draining rec2
    await vi.advanceTimersByTimeAsync(0);
    expect(compactMic.classList.contains('btn-voice-inline-active')).toBe(false);

    fireEvent(input, new CompositionEvent('compositionstart', { bubbles: true }));
    rec2.onresult?.({
      results: { length: 1, 0: { 0: { transcript: 'stale after ime' }, isFinal: true } },
    });
    rec2.onend?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(input.textContent).not.toContain('stale after ime');

    // Paste during drain
    fireEvent.click(compactMic);
    await vi.advanceTimersByTimeAsync(0);
    const rec3 = instances[2];
    rec3.onstart?.();
    rec3.onresult?.({
      results: { length: 1, 0: { 0: { transcript: 'before paste' }, isFinal: false } },
    });
    fireEvent.click(compactMic); // start draining rec3
    await vi.advanceTimersByTimeAsync(0);

    const clipboardData = { files: [], getData: () => ' [pasted]' };
    fireEvent.paste(input, { clipboardData });
    const textAfterPaste = input.textContent;
    rec3.onresult?.({
      results: { length: 1, 0: { 0: { transcript: 'stale after paste' }, isFinal: true } },
    });
    rec3.onend?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(input.textContent).toBe(textAfterPaste);

    // 3. Control: unmodified Stop (no manual edit) still drains late final text cleanly and advances caret
    input.textContent = 'base';
    setCaret(4);
    fireEvent.input(input);
    fireEvent.click(compactMic);
    await vi.advanceTimersByTimeAsync(0);
    const rec4 = instances[3];
    rec4.onstart?.();
    rec4.onresult?.({
      results: { length: 1, 0: { 0: { transcript: 'one' }, isFinal: false } },
    });
    expect(input.textContent).toBe('base one');
    fireEvent.click(compactMic);
    await vi.advanceTimersByTimeAsync(0);
    rec4.onresult?.({
      results: { length: 1, 0: { 0: { transcript: 'one two' }, isFinal: true } },
    });
    rec4.onend?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(input.textContent).toBe('base one two');
    expect(sel.rangeCount).toBeGreaterThan(0);
    expect(sel.getRangeAt(0).startOffset).toBe(12);

    // 4. Counterexample: Stop -> move cursor to 0 without editing text -> late final + onend MUST keep cursor at 0 -> restart inserts at 0
    input.textContent = 'base';
    setCaret(4);
    fireEvent.input(input);
    fireEvent.click(compactMic);
    await vi.advanceTimersByTimeAsync(0);
    const rec5 = instances[4];
    rec5.onstart?.();
    rec5.onresult?.({
      results: { length: 1, 0: { 0: { transcript: 'one' }, isFinal: false } },
    });
    expect(input.textContent).toBe('base one');
    fireEvent.click(compactMic);
    await vi.advanceTimersByTimeAsync(0);

    // Move caret to prefix start while draining without changing text
    setCaret(0);
    rec5.onresult?.({
      results: { length: 1, 0: { 0: { transcript: 'one two' }, isFinal: true } },
    });
    rec5.onend?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(input.textContent).toBe('base one two');
    expect(sel.getRangeAt(0).startOffset).toBe(0);

    // Restarting after drain completes inserts at the preserved offset 0
    fireEvent.click(compactMic);
    await vi.advanceTimersByTimeAsync(0);
    const rec6 = instances[5];
    rec6.onstart?.();
    rec6.onresult?.({
      results: { length: 1, 0: { 0: { transcript: 'first:' }, isFinal: true } },
    });
    expect(input.textContent).toBe('first:base one two');
    fireEvent.click(compactMic);
    await vi.advanceTimersByTimeAsync(0);
    rec6.onend?.();
    await vi.advanceTimersByTimeAsync(0);

    // 5. Suffix caret remapping + blurred saved selection during drain
    input.textContent = 'base tail';
    setCaret(4);
    fireEvent.input(input);
    fireEvent.click(compactMic);
    await vi.advanceTimersByTimeAsync(0);
    const rec7 = instances[6];
    rec7.onstart?.();
    rec7.onresult?.({
      results: { length: 1, 0: { 0: { transcript: 'one' }, isFinal: false } },
    });
    expect(input.textContent).toBe('base one tail');
    fireEvent.click(compactMic);
    await vi.advanceTimersByTimeAsync(0);

    // Move caret into suffix (`base one ta|il`, offset 11), then blur composer cleanly
    setCaret(11);
    input.blur();
    expect(document.activeElement).not.toBe(input);
    sel.removeAllRanges();
    rec7.onresult?.({
      results: { length: 1, 0: { 0: { transcript: 'one two' }, isFinal: true } },
    });
    rec7.onend?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(input.textContent).toBe('base one two tail');

    // Restart while blurred: must resume at remapped suffix offset 15 (`base one two ta|il`)
    fireEvent.click(compactMic);
    await vi.advanceTimersByTimeAsync(0);
    const rec8 = instances[7];
    rec8.onstart?.();
    rec8.onresult?.({
      results: { length: 1, 0: { 0: { transcript: 'mid' }, isFinal: true } },
    });
    expect(input.textContent).toBe('base one two ta midil');
    fireEvent.click(compactMic);
    await vi.advanceTimersByTimeAsync(0);
    rec8.onend?.();
    await vi.advanceTimersByTimeAsync(0);

    // 6. Round 3 P0 counterexample: non-collapsed suffix selection starting right at segment-end boundary [8, 13] (' tail')
    input.focus();
    input.textContent = 'base tail';
    setCaret(4);
    fireEvent.input(input);
    fireEvent.click(compactMic);
    await vi.advanceTimersByTimeAsync(0);
    const rec9 = instances[8];
    rec9.onstart?.();
    rec9.onresult?.({
      results: { length: 1, 0: { 0: { transcript: 'one' }, isFinal: false } },
    });
    expect(input.textContent).toBe('base one tail');
    fireEvent.click(compactMic);
    await vi.advanceTimersByTimeAsync(0);

    // Select suffix ' tail' starting at prevBeforeLen = 8 -> [8, 13]
    const suffixRange = document.createRange();
    const textNode9 = input.firstChild as Text;
    suffixRange.setStart(textNode9, 8);
    suffixRange.setEnd(textNode9, 13);
    sel.removeAllRanges();
    sel.addRange(suffixRange);
    fireEvent(document, new Event('selectionchange'));

    rec9.onresult?.({
      results: { length: 1, 0: { 0: { transcript: 'one two' }, isFinal: true } },
    });
    rec9.onend?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(input.textContent).toBe('base one two tail');
    expect(sel.rangeCount).toBeGreaterThan(0);
    expect(sel.toString()).toBe(' tail');
    expect(sel.getRangeAt(0).startOffset).toBe(12);
    expect(sel.getRangeAt(0).endOffset).toBe(17);

    // Restarting dictation must replace ONLY the preserved ' tail' selection, keeping 'base one two' intact
    fireEvent.click(compactMic);
    await vi.advanceTimersByTimeAsync(0);
    const rec10 = instances[9];
    rec10.onstart?.();
    rec10.onresult?.({
      results: { length: 1, 0: { 0: { transcript: 'end' }, isFinal: true } },
    });
    expect(input.textContent).toBe('base one two end');
  });

  it('synchronously starts a new Web Speech recognizer inside the gesture on immediate restart before prior stop drain finishes', async () => {
    const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    render(
      <SessionControls
        ws={ws}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );

    const input = document.querySelector('.controls-input') as HTMLDivElement;
    input.focus();
    input.textContent = 'hello world';
    const sel = window.getSelection()!;
    const midRange = document.createRange();
    midRange.setStart(input.firstChild as Text, 5);
    midRange.collapse(true);
    sel.removeAllRanges();
    sel.addRange(midRange);
    fireEvent.input(input);

    const compactMic = document.querySelector('.btn-voice-embedded.btn-voice-embedded-compact') as HTMLButtonElement;
    inUserGesture = true;
    fireEvent.pointerDown(compactMic, { pointerId: 30, button: 0, pointerType: 'touch', isPrimary: true });
    fireEvent.pointerUp(compactMic, { pointerId: 30, button: 0, pointerType: 'touch', isPrimary: true });
    inUserGesture = false;
    fireEvent.click(compactMic);
    await vi.advanceTimersByTimeAsync(0);

    expect(instances).toHaveLength(1);
    const rec1 = instances[0];
    rec1.onstart?.();
    rec1.onresult?.({
      results: { length: 1, 0: { 0: { transcript: 'there' }, isFinal: false } },
    });
    expect(input.textContent).toBe('hello there world');

    // Tap 2: Stop, deliberately deferring rec1.onend until AFTER Tap 3
    fireEvent.pointerDown(compactMic, { pointerId: 31, button: 0, pointerType: 'touch', isPrimary: true });
    fireEvent.click(compactMic);
    await vi.advanceTimersByTimeAsync(0);
    expect(compactMic.classList.contains('btn-voice-inline-active')).toBe(false);

    // Move caret to offset 0 while rec1 is still draining
    const startRange = document.createRange();
    startRange.setStart(input.firstChild as Text, 0);
    startRange.collapse(true);
    sel.removeAllRanges();
    sel.addRange(startRange);
    fireEvent(document, new Event('selectionchange'));

    // Tap 3: Restart immediately inside synchronous tap release BEFORE rec1.onend arrives
    inUserGesture = true;
    fireEvent.pointerDown(compactMic, { pointerId: 32, button: 0, pointerType: 'touch', isPrimary: true });
    fireEvent.pointerUp(compactMic, { pointerId: 32, button: 0, pointerType: 'touch', isPrimary: true });
    inUserGesture = false;
    fireEvent.click(compactMic);
    await vi.advanceTimersByTimeAsync(0);

    // Must synchronously allocate & start rec2 inside the user gesture (only 1 new recognizer, no VoiceOverlay)
    expect(document.querySelector('.voice-overlay')).toBeNull();
    expect(instances).toHaveLength(2);
    expect(instances[1].start).toHaveBeenCalledTimes(1);
    expect(instances[1].startCallDepthInsideGesture).toBe(true);
    expect(rec1.abort).toHaveBeenCalled();

    // Deferred old rec1 callbacks & onend arrive after Tap 3 -> ignored cleanly without affecting rec2 or existing text
    rec1.onresult?.({
      results: { length: 1, 0: { 0: { transcript: 'stale from round one' }, isFinal: true } },
    });
    rec1.onend?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(input.textContent).toBe('hello there world');
    expect(compactMic.classList.contains('btn-voice-inline-active')).toBe(true);

    // New recognizer inserts spoken words cleanly at the moved cursor (offset 0)
    const rec2 = instances[1];
    rec2.onstart?.();
    rec2.onresult?.({
      results: { length: 1, 0: { 0: { transcript: 'Hi,' }, isFinal: true } },
    });
    expect(input.textContent).toBe('Hi,hello there world');
  });

  it('switches to compact inline dictation immediately upon focusing an empty mobile composer and dictates cleanly inside gesture', async () => {
    const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    render(
      <SessionControls
        ws={ws}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );

    const input = document.querySelector('.controls-input') as HTMLDivElement;
    expect(document.querySelector('.btn-voice-embedded')?.classList.contains('btn-voice-embedded-compact')).toBe(false);

    // Focusing empty composer immediately reveals compact inline mic without any text typed
    fireEvent(input, new FocusEvent('focusin', { bubbles: true }));
    const compactMic = document.querySelector('.btn-voice-embedded.btn-voice-embedded-compact') as HTMLButtonElement;
    expect(compactMic).not.toBeNull();
    expect(compactMic.getAttribute('data-voice-mode')).toBe('inline-compact');

    inUserGesture = true;
    fireEvent.pointerDown(compactMic, { pointerId: 40, button: 0, pointerType: 'touch', isPrimary: true });
    fireEvent.pointerUp(compactMic, { pointerId: 40, button: 0, pointerType: 'touch', isPrimary: true });
    inUserGesture = false;
    fireEvent.click(compactMic);
    await vi.advanceTimersByTimeAsync(0);

    expect(document.querySelector('.voice-overlay')).toBeNull();
    expect(instances).toHaveLength(1);
    expect(instances[0].start).toHaveBeenCalledTimes(1);
    expect(instances[0].startCallDepthInsideGesture).toBe(true);

    instances[0].onstart?.();
    instances[0].onresult?.({
      results: { length: 1, 0: { 0: { transcript: 'hello' }, isFinal: true } },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(input.textContent).toBe('hello');

    // Compact mobile Send button appears alongside compact mic and sends while stopping active dictation cleanly
    const compactSend = document.querySelector('.btn-send-embedded-compact') as HTMLButtonElement;
    expect(compactSend).not.toBeNull();
    expect(compactSend.disabled).toBe(false);
    fireEvent.click(compactSend);
    expect(instances[0].abort).toHaveBeenCalled();
    expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
      sessionName: 'deck_main',
      text: 'hello',
    }));
    // Late recognizer callbacks after send must not overwrite the cleared composer
    instances[0].onresult?.({
      results: { length: 1, 0: { 0: { transcript: 'stale after send' }, isFinal: true } },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(input.textContent).toBe('');
    // Blurring empty composer reverts compact mic visual mode back to idle while keeping Send visible & disabled
    fireEvent(input, new FocusEvent('focusout', { bubbles: true }));
    const postBlurSend = document.querySelector('.btn-send-embedded-compact') as HTMLButtonElement | null;
    expect(postBlurSend).not.toBeNull();
    expect(postBlurSend!.disabled).toBe(true);
    expect(document.querySelector('.btn-voice-embedded')?.classList.contains('btn-voice-embedded-compact')).toBe(false);
  });

  it('rescues baseText + partial transcript into composer without auto-sending on empty-updated interim timeouts, rec.stop throw, and native stop timeout', async () => {
    const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;

    // 1. Browser Web Speech: interim -> trailing empty '' update -> WEB_FINAL_DRAIN_MS timeout restores once without sending
    const webView = render(
      <SessionControls
        ws={ws}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );
    const webInput = document.querySelector('.controls-input') as HTMLElement;
    webInput.textContent = 'Fix bug:';
    fireEvent.input(webInput);
    webInput.blur();
    fireEvent.blur(webInput);
    await vi.advanceTimersByTimeAsync(0);

    inUserGesture = true;
    fireEvent(webInput, Object.assign(new Event('pointerdown', { bubbles: true, cancelable: true }), {
      clientX: 180, clientY: 500, pointerId: 91, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
    }));
    inUserGesture = false;
    await vi.advanceTimersByTimeAsync(350);
    const webRec = instances[0]!;
    webRec.onstart?.();
    webRec.onresult?.({
      results: { length: 1, 0: { 0: { transcript: 'check browser timeout' }, isFinal: false } },
    });
    // Trailing empty interim must NOT wipe session.lastText or suppress timeout rescue
    webRec.onresult?.({
      results: { length: 1, 0: { 0: { transcript: '' }, isFinal: false } },
    });
    await vi.advanceTimersByTimeAsync(0);
    fireEvent(webInput, Object.assign(new Event('pointerup', { bubbles: true, cancelable: true }), {
      clientX: 180, clientY: 500, pointerId: 91, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
    }));
    await vi.advanceTimersByTimeAsync(VoiceInput.WEB_FINAL_DRAIN_MS + 100);

    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
    expect(webInput.textContent).toBe('Fix bug: check browser timeout');
    expect(document.querySelector('.voice-hold-hud')).toBeNull();

    // 1b. Browser Web Speech rec.stop() synchronous throw -> rescues baseText + partial once without sending
    webInput.textContent = 'Throw base:';
    fireEvent.input(webInput);
    webInput.blur();
    fireEvent.blur(webInput);
    await vi.advanceTimersByTimeAsync(0);

    inUserGesture = true;
    fireEvent(webInput, Object.assign(new Event('pointerdown', { bubbles: true, cancelable: true }), {
      clientX: 180, clientY: 500, pointerId: 93, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
    }));
    inUserGesture = false;
    await vi.advanceTimersByTimeAsync(350);
    const throwRec = instances[instances.length - 1]!;
    throwRec.onstart?.();
    throwRec.onresult?.({
      results: { length: 1, 0: { 0: { transcript: 'before stop throw' }, isFinal: false } },
    });
    throwRec.stop = vi.fn(() => {
      throw new Error('sync_stop_boom');
    });
    await vi.advanceTimersByTimeAsync(0);
    fireEvent(webInput, Object.assign(new Event('pointerup', { bubbles: true, cancelable: true }), {
      clientX: 180, clientY: 500, pointerId: 93, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
    }));
    await vi.advanceTimersByTimeAsync(100);

    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
    expect(webInput.textContent).toBe('Throw base: before stop throw');
    expect(document.querySelector('.voice-hold-hud')).toBeNull();

    // 1c. Explicit cancel still discards spoken text, and normal onend still sends cleanly
    webInput.textContent = '';
    fireEvent.input(webInput);
    webInput.blur();
    fireEvent.blur(webInput);
    await vi.advanceTimersByTimeAsync(0);

    inUserGesture = true;
    fireEvent(webInput, Object.assign(new Event('pointerdown', { bubbles: true, cancelable: true }), {
      clientX: 200, clientY: 500, pointerId: 94, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
    }));
    inUserGesture = false;
    await vi.advanceTimersByTimeAsync(350);
    const cancelRec = instances[instances.length - 1]!;
    cancelRec.onstart?.();
    cancelRec.onresult?.({
      results: { length: 1, 0: { 0: { transcript: 'discard me' }, isFinal: false } },
    });
    fireEvent(webInput, Object.assign(new Event('pointermove', { bubbles: true, cancelable: true }), {
      clientX: 130, clientY: 500, pointerId: 94, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
    }));
    fireEvent(webInput, Object.assign(new Event('pointerup', { bubbles: true, cancelable: true }), {
      clientX: 130, clientY: 500, pointerId: 94, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
    }));
    await vi.advanceTimersByTimeAsync(0);
    expect(webInput.textContent).toBe('');
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();

    inUserGesture = true;
    fireEvent(webInput, Object.assign(new Event('pointerdown', { bubbles: true, cancelable: true }), {
      clientX: 180, clientY: 500, pointerId: 95, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
    }));
    inUserGesture = false;
    await vi.advanceTimersByTimeAsync(350);
    const sendRec = instances[instances.length - 1]!;
    sendRec.onstart?.();
    sendRec.onresult?.({
      results: { length: 1, 0: { 0: { transcript: 'normal end send' }, isFinal: true } },
    });
    fireEvent(webInput, Object.assign(new Event('pointerup', { bubbles: true, cancelable: true }), {
      clientX: 180, clientY: 500, pointerId: 95, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
    }));
    sendRec.onend?.();
    await vi.advanceTimersByTimeAsync(300);
    expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({ text: 'normal end send' }));
    webView.unmount();
    ws.sendSessionCommand.mockClear();

    // 2. Capacitor native stop timeout (hung recognition.stop()) with baseText + partial -> restores once into composer, zero send
    for (const key of Object.keys(nativeListeners)) delete nativeListeners[key];
    nativeBridge.available.mockReset().mockResolvedValue({ available: true });
    nativeBridge.checkPermissions.mockReset().mockResolvedValue({ speechRecognition: 'granted' });
    nativeBridge.requestPermissions.mockReset().mockResolvedValue({ speechRecognition: 'granted' });
    nativeBridge.start.mockReset().mockResolvedValue(undefined);
    nativeBridge.stop.mockReset().mockImplementation(() => new Promise<void>(() => {}));
    nativeBridge.prewarm.mockReset().mockResolvedValue(undefined);
    nativeBridge.performHaptic.mockReset().mockResolvedValue(undefined);
    nativeBridge.addListener.mockReset().mockImplementation(async (eventName: string, handler: (data: any) => void) => {
      nativeListeners[eventName] = handler;
      return { remove: async () => { if (nativeListeners[eventName] === handler) delete nativeListeners[eventName]; } };
    });

    const origCap = (globalThis as any).Capacitor;
    VoiceInput.setVoiceRecognitionEngine('builtin');
    (globalThis as any).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      isPluginAvailable: () => true,
    };
    try {
      render(
        <SessionControls
          ws={ws}
          activeSession={makeSession()}
          quickData={makeQuickData()}
          sessions={[]}
          subSessions={[]}
          serverId="srv-1"
        />,
      );
      await vi.advanceTimersByTimeAsync(0);
      const nativeInput = document.querySelector('.controls-input') as HTMLElement;
      nativeInput.textContent = 'Native draft:';
      fireEvent.input(nativeInput);
      nativeInput.blur();
      fireEvent.blur(nativeInput);
      await vi.advanceTimersByTimeAsync(0);

      fireEvent(nativeInput, Object.assign(new Event('pointerdown', { bubbles: true, cancelable: true }), {
        clientX: 180, clientY: 500, pointerId: 92, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
      }));
      await vi.advanceTimersByTimeAsync(350);
      await vi.advanceTimersByTimeAsync(0);
      nativeListeners.partialResults?.({ matches: ['hung native stop'], isFinal: false });
      await vi.advanceTimersByTimeAsync(0);
      fireEvent(nativeInput, Object.assign(new Event('pointerup', { bubbles: true, cancelable: true }), {
        clientX: 180, clientY: 500, pointerId: 92, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
      }));
      await vi.advanceTimersByTimeAsync(20_500);

      expect(ws.sendSessionCommand).not.toHaveBeenCalled();
      expect(nativeInput.textContent).toBe('Native draft: hung native stop');
      expect(document.querySelector('.voice-hold-hud')).toBeNull();
    } finally {
      await VoiceInput.stopListening({ abort: true });
      (globalThis as any).Capacitor = origCap;
    }
  });

  it('reactivates Web Speech in VoiceOverlay on pointerDown -> pointerUp -> click after stopping without aborting the primed instance', async () => {
    const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    render(
      <SessionControls
        ws={ws}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );

    const micBtn = document.querySelector('.btn-voice-embedded') as HTMLButtonElement;
    inUserGesture = true;
    fireEvent.pointerDown(micBtn, { pointerId: 1, button: 0, pointerType: 'touch', isPrimary: true });
    fireEvent.pointerUp(micBtn, { pointerId: 1, button: 0, pointerType: 'touch', isPrimary: true });
    inUserGesture = false;
    fireEvent.click(micBtn);
    await vi.advanceTimersByTimeAsync(0);

    expect(instances).toHaveLength(1);
    const rec1 = instances[0];
    rec1.onstart?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('.voice-overlay-mic-active')).not.toBeNull();

    const overlayMic = document.querySelector('.voice-overlay-mic') as HTMLButtonElement;
    const micPointer = (type: string, pointerId: number) => {
      const eventName = ('on' + type.toLowerCase()) in overlayMic ? type.toLowerCase() : type;
      const ev = new MouseEvent(eventName, { bubbles: true, button: 0, clientX: 50, clientY: 50 });
      Object.defineProperty(ev, 'pointerId', { value: pointerId });
      fireEvent(overlayMic, ev);
    };

    // Stop via mic tap
    micPointer('PointerDown', 101);
    micPointer('PointerUp', 101);
    fireEvent.click(overlayMic, { detail: 1 });
    expect(rec1.stop).toHaveBeenCalledTimes(1);
    rec1.onend?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('.voice-overlay-mic-active')).toBeNull();
    expect(VoiceInput.needsPointerDownGesturePrime()).toBe(true);

    // Wait outside double-tap window, then tap mic again: pointerDown primes inside gesture -> pointerUp -> click adopts WITHOUT abort()
    await vi.advanceTimersByTimeAsync(400);
    inUserGesture = true;
    micPointer('PointerDown', 102);
    inUserGesture = false;
    expect(instances).toHaveLength(2);
    const rec2 = instances[1];
    expect(rec2.startCallDepthInsideGesture).toBe(true);
    await vi.advanceTimersByTimeAsync(30);
    micPointer('PointerUp', 102);
    fireEvent.click(overlayMic, { detail: 1 });
    await vi.advanceTimersByTimeAsync(0);

    expect(rec2.abort).not.toHaveBeenCalled();
    expect(instances).toHaveLength(2);
    rec2.onstart?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('.voice-overlay-mic-active')).not.toBeNull();
    expect(VoiceInput.isListening()).toBe(true);

    // Rapid empty double-tap still triggers toggle cleanly rather than dropping into empty send
    micPointer('PointerDown', 103);
    micPointer('PointerUp', 103);
    fireEvent.click(overlayMic, { detail: 1 });
    rec2.onend?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(VoiceInput.isListening()).toBe(false);

    micPointer('PointerDown', 104);
    micPointer('PointerUp', 104);
    fireEvent.click(overlayMic, { detail: 2 });
    await vi.advanceTimersByTimeAsync(0);
    expect(instances).toHaveLength(3);
    expect(instances[2].abort).not.toHaveBeenCalled();
    instances[2].onstart?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(VoiceInput.isListening()).toBe(true);
  });

  it('counterexample (P0-2): never speculatively calls Web Speech rec.start() on fast or slow composer taps when permission is prompt/denied/unknown, while keeping confirmed holds & explicit mic taps working', async () => {
    for (const mode of ['prompt', 'denied', 'unobservable'] as const) {
      resetRemoteVoiceClientForTesting();
      instances = [];
      stubMicPermissionState(
        mode === 'unobservable'
          ? undefined
          : async () => ({ state: mode, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
      );
      const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
      const view = render(
        <SessionControls
          ws={ws}
          activeSession={makeSession()}
          quickData={makeQuickData()}
          sessions={[]}
          subSessions={[]}
          serverId="srv-1"
        />,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(VoiceInput.needsComposerHoldGesturePrime()).toBe(false);
      expect(VoiceInput.needsNonBlockingComposerPointerDownPrime()).toBe(false);
      expect(VoiceInput.needsPointerDownGesturePrime()).toBe(true);

      const input = document.querySelector('.controls-input') as HTMLElement;
      // Fast 60ms tap -> ZERO rec.start()
      inUserGesture = true;
      fireEvent(input, Object.assign(new Event('pointerdown', { bubbles: true, cancelable: true }), {
        clientX: 180, clientY: 500, pointerId: 301, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
      }));
      inUserGesture = false;
      expect(instances).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(60);
      fireEvent(input, Object.assign(new Event('pointerup', { bubbles: true, cancelable: true }), {
        clientX: 180, clientY: 500, pointerId: 301, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
      }));
      await vi.advanceTimersByTimeAsync(50);
      expect(instances).toHaveLength(0);

      // Slow 220ms tap (past 140ms, before 350ms HUD) -> ZERO rec.start()
      inUserGesture = true;
      fireEvent(input, Object.assign(new Event('pointerdown', { bubbles: true, cancelable: true }), {
        clientX: 180, clientY: 500, pointerId: 302, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
      }));
      inUserGesture = false;
      await vi.advanceTimersByTimeAsync(220);
      expect(instances).toHaveLength(0);
      fireEvent(input, Object.assign(new Event('pointerup', { bubbles: true, cancelable: true }), {
        clientX: 180, clientY: 500, pointerId: 302, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
      }));
      await vi.advanceTimersByTimeAsync(200);
      expect(instances).toHaveLength(0);
      view.unmount();
    }

    // Confirmed hold (350ms) when permission was 'prompt' STILL invokes rec.start() on HUD confirmation
    resetRemoteVoiceClientForTesting();
    instances = [];
    stubMicPermissionState(async () => ({ state: 'prompt', addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const wsHold = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    render(
      <SessionControls
        ws={wsHold}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );
    await vi.advanceTimersByTimeAsync(0);
    const holdInput = document.querySelector('.controls-input') as HTMLElement;
    holdInput.blur();
    fireEvent(holdInput, Object.assign(new Event('pointerdown', { bubbles: true, cancelable: true }), {
      clientX: 180, clientY: 500, pointerId: 303, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
    }));
    await vi.advanceTimersByTimeAsync(349);
    expect(instances).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(instances).toHaveLength(1);
    expect(instances[0].start).toHaveBeenCalledTimes(1);
    fireEvent(holdInput, Object.assign(new Event('pointerup', { bubbles: true, cancelable: true }), {
      clientX: 180, clientY: 500, pointerId: 303, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
    }));
    await vi.advanceTimersByTimeAsync(50);
  });

  it('counterexample (P0-1): captures silently before 350ms HUD when Web Speech or native permission probe resolves at ~180ms during hold, and never starts if released at 170ms', async () => {
    // A. Browser Web Speech: permissions.query still pending at t=0 and t=140ms, resolves 'granted' at t=180ms
    let resolvePermQuery!: (status: { state: string; addEventListener?: any; removeEventListener?: any }) => void;
    stubMicPermissionState(() => new Promise((resolve) => { resolvePermQuery = resolve; }));
    const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    const view = render(
      <SessionControls
        ws={ws}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );
    const input = document.querySelector('.controls-input') as HTMLElement;
    fireEvent(input, Object.assign(new Event('pointerdown', { bubbles: true, cancelable: true }), {
      clientX: 180, clientY: 500, pointerId: 310, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
    }));
    expect(instances).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(140);
    expect(instances).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(40); // t=180ms
    resolvePermQuery({ state: 'granted', addEventListener: vi.fn(), removeEventListener: vi.fn() });
    await vi.advanceTimersByTimeAsync(0);
    expect(instances).toHaveLength(1);
    expect(instances[0].start).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.voice-hold-hud')).toBeNull();

    instances[0].onstart?.();
    instances[0].onresult?.({
      results: { length: 1, 0: { 0: { transcript: 'late ready opening' }, isFinal: false } },
    });
    await vi.advanceTimersByTimeAsync(170); // t=350ms HUD opens and adopts same instance
    expect(instances).toHaveLength(1);
    expect(document.querySelector('.voice-hold-hud')).not.toBeNull();
    expect(document.querySelector('.voice-hold-hud-transcript')?.textContent).toBe('late ready opening');
    fireEvent(input, Object.assign(new Event('pointerup', { bubbles: true, cancelable: true }), {
      clientX: 180, clientY: 500, pointerId: 310, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
    }));
    instances[0].onend?.();
    await vi.advanceTimersByTimeAsync(400);
    expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({ text: 'late ready opening' }));

    // A2. Release at 170ms -> 180ms permission resolution never triggers rec.start()
    resetRemoteVoiceClientForTesting();
    instances = [];
    let resolveLateCancelQuery!: (status: { state: string; addEventListener?: any; removeEventListener?: any }) => void;
    stubMicPermissionState(() => new Promise((resolve) => { resolveLateCancelQuery = resolve; }));
    fireEvent(input, Object.assign(new Event('pointerdown', { bubbles: true, cancelable: true }), {
      clientX: 180, clientY: 500, pointerId: 311, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
    }));
    await vi.advanceTimersByTimeAsync(140);
    expect(instances).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(30); // t=170ms
    fireEvent(input, Object.assign(new Event('pointerup', { bubbles: true, cancelable: true }), {
      clientX: 180, clientY: 500, pointerId: 311, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
    }));
    await vi.advanceTimersByTimeAsync(10); // t=180ms after release
    resolveLateCancelQuery({ state: 'granted', addEventListener: vi.fn(), removeEventListener: vi.fn() });
    await vi.advanceTimersByTimeAsync(200);
    expect(instances).toHaveLength(0);
    view.unmount();

    // B. Capacitor native (StreamingSpeech): checkPermissions pending past 140ms, resolves 'granted' at 180ms
    stubMicPermissionState(undefined);
    VoiceInput.setVoiceRecognitionEngine('builtin');
    await VoiceInput.prewarm({ forceRefresh: true }).catch(() => {});
    for (const key of Object.keys(nativeListeners)) delete nativeListeners[key];
    for (const key of Object.keys(systemSpeechListeners)) delete systemSpeechListeners[key];
    let resolveNativePerms!: (v: { speechRecognition: string }) => void;
    nativeBridge.available.mockReset().mockResolvedValue({ available: true });
    nativeBridge.checkPermissions
      .mockReset()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveNativePerms = resolve; }))
      .mockResolvedValue({ speechRecognition: 'granted' });
    nativeBridge.requestPermissions.mockReset().mockResolvedValue({ speechRecognition: 'granted' });
    nativeBridge.start.mockReset().mockResolvedValue(undefined);
    nativeBridge.stop.mockReset().mockResolvedValue(undefined);
    nativeBridge.prewarm.mockReset().mockResolvedValue(undefined);
    nativeBridge.addListener.mockReset().mockImplementation(async (eventName: string, handler: (data: any) => void) => {
      nativeListeners[eventName] = handler;
      return { remove: async () => { if (nativeListeners[eventName] === handler) delete nativeListeners[eventName]; } };
    });

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      isPluginAvailable: () => true,
    });
    const viewNative = render(
      <SessionControls
        ws={ws}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );
    const nativeInput = document.querySelector('.controls-input') as HTMLElement;
    fireEvent(nativeInput, Object.assign(new Event('pointerdown', { bubbles: true, cancelable: true }), {
      clientX: 180, clientY: 500, pointerId: 312, button: 0, buttons: 1, pointerType: 'touch', isPrimary: true,
    }));
    expect(nativeBridge.start).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(140);
    expect(nativeBridge.start).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(40); // t=180ms
    resolveNativePerms({ speechRecognition: 'granted' });
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1); // t=181ms (< 350ms HUD)
    expect(nativeBridge.start).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.voice-hold-hud')).toBeNull();
    nativeListeners.partialResults?.({ matches: ['native late ready'], isFinal: false });
    await vi.advanceTimersByTimeAsync(169); // t=350ms HUD adopts without restarting
    expect(nativeBridge.start).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.voice-hold-hud')).not.toBeNull();
    expect(document.querySelector('.voice-hold-hud-transcript')?.textContent).toBe('native late ready');
    fireEvent(nativeInput, Object.assign(new Event('pointerup', { bubbles: true, cancelable: true }), {
      clientX: 180, clientY: 500, pointerId: 312, button: 0, buttons: 0, pointerType: 'touch', isPrimary: true,
    }));
    nativeListeners.listeningState?.({ status: 'stopped' });
    await vi.advanceTimersByTimeAsync(400);
    viewNative.unmount();
  });
});
