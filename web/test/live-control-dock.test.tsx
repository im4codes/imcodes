import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/preact';
import en from '../src/i18n/locales/en.json';
import zhCN from '../src/i18n/locales/zh-CN.json';
import zhTW from '../src/i18n/locales/zh-TW.json';
import es from '../src/i18n/locales/es.json';
import ru from '../src/i18n/locales/ru.json';
import ja from '../src/i18n/locales/ja.json';
import ko from '../src/i18n/locales/ko.json';

let currentLang: 'en' | 'zh-CN' = 'en';

function lookup(bundle: unknown, key: string, params?: Record<string, string | number>): string {
  const parts = key.split('.');
  let cur: unknown = bundle;
  for (const part of parts) {
    if (!cur || typeof cur !== 'object') {
      return typeof params?.defaultValue === 'string' ? params.defaultValue : key;
    }
    cur = (cur as Record<string, unknown>)[part];
  }
  if (typeof cur !== 'string') {
    return typeof params?.defaultValue === 'string' ? params.defaultValue : key;
  }
  if (!params) return cur;
  return cur.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(params[k] ?? ''));
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string | number>) => (
      lookup(currentLang === 'zh-CN' ? zhCN : en, key, params)
    ),
    i18n: { language: currentLang },
  }),
}));

import { LiveControlHost } from '../src/components/LiveControlHost.js';
import { liveControlFleetRegistry } from '../src/lib/live-control/fleet-registry.js';
import {
  isTransientModelToolParseError,
  liveControlSessionHub,
} from '../src/lib/live-control/session-hub.js';
import { registerLiveControlProvider } from '../src/lib/live-control/provider-registry.js';
import type { LiveControlProviderEvents } from '@shared/live-control.js';
import { resolveScopedAccountUserId } from '../src/api.js';

describe('LiveControlDock & LiveControlSettingsModal', () => {
  beforeEach(() => {
    currentLang = 'en';
    liveControlFleetRegistry.resetAccountState();
    vi.spyOn(liveControlSessionHub, 'loadConfig').mockResolvedValue();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    liveControlFleetRegistry.resetAccountState();
  });

  it('updates target dropdown on same-count target replacement without reopening', () => {
    const unsub1 = liveControlFleetRegistry.registerWallTarget({
      hostKey: 'host-a', serverId: 'srv-a', displayName: 'Alpha Host', online: true, canView: true, canExecute: true, slot: 1,
    });
    render(<LiveControlHost />);
    act(() => { liveControlSessionHub.openDock('wall_grid'); });
    expect(screen.getByRole('option', { name: '#1 Alpha Host' })).toBeTruthy();

    let unsub2: (() => void) | undefined;
    act(() => {
      unsub1();
      unsub2 = liveControlFleetRegistry.registerWallTarget({
        hostKey: 'host-b', serverId: 'srv-b', displayName: 'Beta Host', online: true, canView: true, canExecute: true, slot: 1,
      });
    });
    expect(screen.queryByRole('option', { name: '#1 Alpha Host' })).toBeNull();
    expect(screen.getByRole('option', { name: '#1 Beta Host' })).toBeTruthy();
    unsub2?.();
  });

  it('renders localized zh-CN confirmation card, action log, switch_view mode, mic fallback, and install errors', async () => {
    currentLang = 'zh-CN';
    const un1 = liveControlFleetRegistry.registerWallTarget({
      hostKey: 'h1', serverId: 's1', displayName: 'Win10', online: true, canView: true, canExecute: true, slot: 1,
    });
    const un2 = liveControlFleetRegistry.registerWallTarget({
      hostKey: 'h2', serverId: 's2', displayName: 'Mac', online: true, canView: true, canExecute: true, slot: 2,
    });
    render(<LiveControlHost />);

    await act(async () => {
      liveControlSessionHub.openDock('local');
      liveControlFleetRegistry.patchState({
        localNodeError: 'elevation_declined',
        lastFallbackReason: 'microphone_denied',
      });
      await liveControlSessionHub.executor.executeTool('switch_view', { mode: 'wall_grid' });
      await liveControlSessionHub.executor.executeTool('operate_fleet', {
        targets: 'all',
        action: 'press_key',
        key: 'Enter',
      });
    });

    expect(screen.getByText('启用本机受控节点失败：已取消管理员授权。')).toBeTruthy();
    expect(screen.getByText('已自动降级：麦克风权限被拒绝。')).toBeTruthy();
    expect(screen.getByRole('alertdialog', { name: '确认批量操控多台电脑' })).toBeTruthy();
    expect(screen.getByText('即将对 2 台主机执行 按键(Enter)：Win10, Mac')).toBeTruthy();
    expect(screen.queryByText(/press_key\(/)).toBeNull();

    await act(async () => {
      await liveControlSessionHub.executor.stopActions();
    });

    fireEvent.click(screen.getByRole('button', { name: '流水' }));
    expect(screen.getByText('切换视图为 桌面墙')).toBeTruthy();
    expect(screen.queryByText(/wall_grid/)).toBeNull();
    expect(screen.getByText('已执行全局急停')).toBeTruthy();
    un1();
    un2();
  });

  it('clears pending draft API key when changing endpoint URL or provider before saving', async () => {
    const saveSpy = vi.spyOn(liveControlSessionHub, 'saveConfig').mockResolvedValue({ ok: true });

    render(<LiveControlHost />);
    act(() => { liveControlSessionHub.openDock('single'); });
    fireEvent.click(screen.getByRole('button', { name: 'Live Control Settings' }));
    fireEvent.click(screen.getByRole('button', { name: '+ Add Profile' }));
    const keyInput = screen.getByPlaceholderText('Optional API key') as HTMLInputElement;
    fireEvent.input(keyInput, { target: { value: 'sk-endpoint-a-secret' } });
    expect(keyInput.value).toBe('sk-endpoint-a-secret');

    const urlInput = screen.getByPlaceholderText('wss://192.168.2.70:9529/v1/realtime') as HTMLInputElement;
    fireEvent.input(urlInput, { target: { value: 'wss://endpoint-b.example.com/v1/realtime' } });
    expect((screen.getByPlaceholderText('Optional API key') as HTMLInputElement).value).toBe('');

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(saveSpy).toHaveBeenCalledTimes(1);
    const savedPayload = saveSpy.mock.calls[0]![0];
    expect(savedPayload.profiles[0]?.apiKey).toBeUndefined();
    expect(saveSpy.mock.calls[0]![1]?.pendingKeys).toEqual([]);
  });

  it('recognizes /api/live-control/computer-use in resolveScopedAccountUserId', () => {
    expect(typeof resolveScopedAccountUserId).toBe('function');
    // Unregistered serverId safely resolves to null (primary scope).
    expect(resolveScopedAccountUserId('/api/live-control/computer-use?serverId=srv-unregistered')).toBeNull();
  });

  it('toggles headphone full-duplex mode and clears playback echo gate immediately on interrupt()', async () => {
    vi.useFakeTimers();
    try {
      const { LiveAudioIo } = await import('../src/lib/live-control/audio-io.js');
      const fakeNodes: Array<{ onended?: () => void }> = [];
      class FakeAudioContext {
        state = 'running';
        currentTime = 0;
        destination = {};
        createBuffer() {
          return { duration: 0.2, copyToChannel: () => {} };
        }
        createBufferSource() {
          const listeners = new Map<string, () => void>();
          const node = {
            buffer: null,
            connect: () => {},
            disconnect: () => {},
            stop: () => {},
            start: () => {},
            addEventListener: (ev: string, fn: () => void) => { listeners.set(ev, fn); },
            get onended() { return listeners.get('ended'); },
          };
          fakeNodes.push(node);
          return node;
        }
        resume() { return Promise.resolve(); }
        close() { return Promise.resolve(); }
      }
      const prevAudioCtx = (window as unknown as { AudioContext?: unknown }).AudioContext;
      (window as unknown as { AudioContext: unknown }).AudioContext = FakeAudioContext;
      try {
        const audio = new LiveAudioIo();
        expect(audio.isPlaybackActive(350)).toBe(false);
        // 1 sample float32le
        audio.enqueuePlayback('AAAAAA==', 24_000, 'float32le');
        expect(audio.isPlaybackActive(350)).toBe(true);

        // Playback node ends -> still active inside 350ms tail window.
        fakeNodes[0]?.onended?.();
        vi.advanceTimersByTime(300);
        expect(audio.isPlaybackActive(350)).toBe(true);
        vi.advanceTimersByTime(300);
        expect(audio.isPlaybackActive(350)).toBe(false);

        // Interrupt immediately clears tail window.
        audio.enqueuePlayback('AAAAAA==', 24_000, 'float32le');
        expect(audio.isPlaybackActive(350)).toBe(true);
        audio.interrupt();
        expect(audio.isPlaybackActive(350)).toBe(false);
        audio.dispose();
      } finally {
        (window as unknown as { AudioContext?: unknown }).AudioContext = prevAudioCtx;
      }

      render(<LiveControlHost />);
      act(() => { liveControlSessionHub.openDock('single'); });
      const btn = screen.getByRole('button', { name: 'Speaker' });
      expect(btn.getAttribute('aria-pressed')).toBe('false');
      fireEvent.click(btn);
      expect(liveControlFleetRegistry.getState().headphoneFullDuplex).toBe(true);
      expect(screen.getByRole('button', { name: 'Headphones' }).getAttribute('aria-pressed')).toBe('true');
    } finally {
      vi.useRealTimers();
    }
  });

  it('finalizes streaming transcript entries when spoken.end omits full_text', () => {
    liveControlFleetRegistry.appendTranscript('assistant', 'Hello ', false);
    liveControlFleetRegistry.appendTranscript('assistant', 'world', false);
    liveControlFleetRegistry.appendTranscript('assistant', '', true);
    const entries = liveControlFleetRegistry.getState().transcript;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ role: 'assistant', text: 'Hello world', final: true });

    // Next turn starts a separate entry instead of concatenating onto the previous one.
    liveControlFleetRegistry.appendTranscript('assistant', 'Next turn', false);
    expect(liveControlFleetRegistry.getState().transcript).toHaveLength(2);
    expect(liveControlFleetRegistry.getState().transcript[1]?.text).toBe('Next turn');
  });

  it('keeps live_control i18n keysets identical across all 7 locales', () => {
    const baseKeys = Object.keys((en as { live_control: Record<string, string> }).live_control).sort();
    for (const bundle of [zhCN, zhTW, es, ru, ja, ko]) {
      const keys = Object.keys((bundle as { live_control: Record<string, string> }).live_control).sort();
      expect(keys).toEqual(baseKeys);
    }
    expect(baseKeys.length).toBeGreaterThanOrEqual(135);
  });

  it('auto-scrolls transcript and action log on expand, append, and streaming growth while respecting manual scroll-up > 48px', () => {
    const origScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    let nextTranscriptHeight = 500;
    let nextActionHeight = 400;
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get(this: HTMLElement) {
        if (!this.classList.contains('live-control-scroll')) return 0;
        const col = this.parentElement;
        const parent = col?.parentElement;
        if (!parent) return 0;
        const cols = Array.from(parent.children);
        return cols.indexOf(col!) === 0 ? nextTranscriptHeight : nextActionHeight;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList.contains('live-control-scroll') ? 120 : 0;
      },
    });

    try {
      const { container } = render(<LiveControlHost />);
      act(() => {
        liveControlSessionHub.openDock('single');
        liveControlFleetRegistry.appendTranscript('assistant', 'Line 1', false);
        liveControlFleetRegistry.appendActionLog({
          tool: 'switch_view',
          ok: true,
          summaryKey: 'live_control.log_switch_view',
          summaryParams: { mode: 'single' },
        });
      });

      // 1. First expand MUST scroll both containers to bottom immediately WITHOUT appending anything.
      fireEvent.click(screen.getByRole('button', { name: 'Log' }));
      const scrollBoxes = Array.from(container.querySelectorAll('.live-control-scroll')) as HTMLDivElement[];
      expect(scrollBoxes).toHaveLength(2);
      const [transcriptEl, actionEl] = scrollBoxes as [HTMLDivElement, HTMLDivElement];
      expect(transcriptEl.scrollTop).toBe(500);
      expect(actionEl.scrollTop).toBe(400);

      // 2. Append streaming transcript growth and new action log entry -> stays pinned at bottom.
      nextTranscriptHeight = 540;
      act(() => {
        liveControlFleetRegistry.appendTranscript('assistant', ' more streaming text', false);
      });
      expect(transcriptEl.scrollTop).toBe(540);

      nextActionHeight = 460;
      act(() => {
        liveControlFleetRegistry.appendActionLog({
          tool: 'stop_actions',
          ok: true,
          summaryKey: 'live_control.log_stop_all',
        });
      });
      expect(actionEl.scrollTop).toBe(460);

      // 3. User scrolls up > 48px from bottom -> must NOT yank back down on subsequent updates.
      transcriptEl.scrollTop = 100; // distance = 540 - 100 - 120 = 320 > 48
      fireEvent.scroll(transcriptEl);
      nextTranscriptHeight = 620;
      act(() => {
        liveControlFleetRegistry.appendTranscript('assistant', ' even more text', false);
      });
      expect(transcriptEl.scrollTop).toBe(100);

      actionEl.scrollTop = 50; // distance = 460 - 50 - 120 = 290 > 48
      fireEvent.scroll(actionEl);
      nextActionHeight = 520;
      act(() => {
        liveControlFleetRegistry.appendActionLog({
          tool: 'stop_actions',
          ok: true,
          summaryKey: 'live_control.log_stop_all',
        });
      });
      expect(actionEl.scrollTop).toBe(50);

      // 4. Collapse and re-expand drawer -> MUST reset pinning & scroll both to bottom immediately WITHOUT appending.
      fireEvent.click(screen.getByRole('button', { name: 'Log' }));
      nextTranscriptHeight = 700;
      nextActionHeight = 600;
      fireEvent.click(screen.getByRole('button', { name: 'Log' }));
      const reopenedBoxes = Array.from(container.querySelectorAll('.live-control-scroll')) as HTMLDivElement[];
      expect(reopenedBoxes[0]!.scrollTop).toBe(700);
      expect(reopenedBoxes[1]!.scrollTop).toBe(600);
    } finally {
      if (origScrollHeight) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', origScrollHeight);
      else delete (HTMLElement.prototype as { scrollHeight?: unknown }).scrollHeight;
      if (origClientHeight) Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientHeight);
      else delete (HTMLElement.prototype as { clientHeight?: unknown }).clientHeight;
    }
  });

  it('classifies transient model tool parse errors and auto-clears recoverable lastError in Dock banner', async () => {
    // 1. Pure classifier checks.
    expect(isTransientModelToolParseError('only <param> is allowed inside <function>, got <>')).toBe(true);
    expect(isTransientModelToolParseError('unexpected tag inside <function>')).toBe(true);
    expect(isTransientModelToolParseError('invalid tool call payload')).toBe(true);
    expect(isTransientModelToolParseError('malformed tool xml')).toBe(true);
    expect(isTransientModelToolParseError('tool_call JSON parse error')).toBe(true);
    expect(isTransientModelToolParseError('tool_call_parse_error')).toBe(true);
    expect(isTransientModelToolParseError('tool_call_parse_error: truncated')).toBe(true);
    expect(isTransientModelToolParseError('tool-call-parse-error')).toBe(true);
    expect(isTransientModelToolParseError('tool_call_json_parse_error')).toBe(true);
    expect(isTransientModelToolParseError('fc_parse: bad syntax')).toBe(true);
    expect(isTransientModelToolParseError('fc_parse_error')).toBe(true);
    expect(isTransientModelToolParseError('fc-parse-failed: truncated')).toBe(true);
    expect(isTransientModelToolParseError('invalid_tool_call')).toBe(true);
    expect(isTransientModelToolParseError('invalid_tool_call_error')).toBe(true);
    expect(isTransientModelToolParseError('malformed_tool_call_error')).toBe(true);
    expect(isTransientModelToolParseError('live_control_ws_error')).toBe(false);
    expect(isTransientModelToolParseError('connection_failed')).toBe(false);
    expect(isTransientModelToolParseError('api_key_required_for_endpoint')).toBe(false);
    expect(isTransientModelToolParseError('tool_execution_failed')).toBe(false);
    expect(isTransientModelToolParseError('auth_error')).toBe(false);
    expect(isTransientModelToolParseError('')).toBe(false);

    // 2. Wire a fake provider into SessionHub to verify live Dock banner + recovery semantics.
    let activeEvents: LiveControlProviderEvents | undefined;
    registerLiveControlProvider('custom', () => ({
      id: 'fake-hub-test',
      providerType: 'custom',
      connect: async ({ events }) => {
        activeEvents = events;
        events?.onStateChange?.('connected');
      },
      sendAudioChunk: async () => {},
      sendVisionFrame: async () => {},
      sendToolResult: async () => {},
      disconnect: async () => {},
    }));

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const execSpy = vi.spyOn(liveControlSessionHub.executor, 'executeTool');
    const { LiveAudioIo } = await import('../src/lib/live-control/audio-io.js');
    vi.spyOn(LiveAudioIo.prototype, 'startCapture').mockResolvedValue();

    render(<LiveControlHost />);
    await act(async () => {
      liveControlFleetRegistry.patchState({
        open: true,
        activeProfileId: 'p-test',
        profiles: [{
          id: 'p-test',
          name: 'Test Hub',
          provider: 'custom',
          endpointUrl: 'ws://127.0.0.1:9999/realtime',
          model: 'test',
          voice: null,
          speed: 1,
          hasApiKey: false,
          maskedApiKey: null,
          extraConfig: null,
        }],
      });
      await liveControlSessionHub.connect('p-test');
    });

    expect(activeEvents).toBeDefined();

    // Transient parser jitter MUST warn only and never populate the Dock error banner.
    act(() => {
      activeEvents!.onError!(new Error('only <param> is allowed inside <function>, got <>'));
    });
    expect(liveControlFleetRegistry.getState().lastError).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(
      '[live-control] transient model tool parse error:',
      'only <param> is allowed inside <function>, got <>',
    );
    expect(screen.queryByRole('status')).toBeNull();

    // Genuine non-parser error appears in the Dock banner.
    act(() => {
      activeEvents!.onError!(new Error('temporary_glitch'));
    });
    expect(liveControlFleetRegistry.getState().lastError).toBe('temporary_glitch');
    expect(screen.getByRole('status').textContent).toContain('temporary_glitch');

    // Coded transient parser errors MUST warn only and never overwrite an existing genuine lastError.
    act(() => {
      activeEvents!.onError!(new Error('tool_call_parse_error: truncated'));
      activeEvents!.onError!(new Error('fc_parse_error: truncated'));
      activeEvents!.onError!(new Error('invalid_tool_call: truncated'));
    });
    expect(liveControlFleetRegistry.getState().lastError).toBe('temporary_glitch');
    expect(screen.getByRole('status').textContent).toContain('temporary_glitch');

    // Empty final assistant transcript and user transcript MUST NOT clear genuine lastError.
    act(() => {
      activeEvents!.onTranscript!('assistant', '', true);
      activeEvents!.onTranscript!('user', 'hello', true);
    });
    expect(liveControlFleetRegistry.getState().lastError).toBe('temporary_glitch');

    // Recovery A: non-empty assistant transcript clears lastError & hides banner.
    act(() => {
      activeEvents!.onTranscript!('assistant', '已恢复正常', false);
    });
    expect(liveControlFleetRegistry.getState().lastError).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();

    // Recovery B: failed tool call (ok: false) keeps lastError; ok: true clears it.
    act(() => {
      activeEvents!.onError!(new Error('tool_glitched'));
    });
    execSpy.mockResolvedValueOnce({ ok: false, error: 'still_bad' });
    await act(async () => {
      activeEvents!.onToolCall!({ id: 'tc1', name: 'list_machines', args: {}, reply: async () => {} });
      await Promise.resolve();
    });
    expect(liveControlFleetRegistry.getState().lastError).toBe('tool_glitched');

    execSpy.mockResolvedValueOnce({ ok: true, machines: [] });
    await act(async () => {
      activeEvents!.onToolCall!({ id: 'tc2', name: 'list_machines', args: {}, reply: async () => {} });
      await Promise.resolve();
    });
    expect(liveControlFleetRegistry.getState().lastError).toBeNull();

    // Recovery C: rolling_reconnected and connected states clear lastError.
    act(() => {
      activeEvents!.onError!(new Error('before_roll'));
      activeEvents!.onStateChange!('connected', 'rolling_reconnected');
    });
    expect(liveControlFleetRegistry.getState().lastError).toBeNull();

    act(() => {
      activeEvents!.onError!(new Error('before_connect'));
      activeEvents!.onStateChange!('connected');
    });
    expect(liveControlFleetRegistry.getState().lastError).toBeNull();

    // Fatal onStateChange('error', ...) still cleans up and shows lastError; stale callbacks are ignored.
    const oldEvents = activeEvents!;
    await act(async () => {
      oldEvents.onStateChange!('error', 'fatal_ws_close');
      await Promise.resolve();
    });
    expect(liveControlFleetRegistry.getState().connectionState).toBe('error');
    expect(liveControlFleetRegistry.getState().lastError).toBe('fatal_ws_close');
    act(() => {
      oldEvents.onTranscript!('assistant', 'stale text', false);
      oldEvents.onError!(new Error('stale error'));
    });
    expect(liveControlFleetRegistry.getState().lastError).toBe('fatal_ws_close');
  });

  it('isolates throttled LiveAudioIo mic level updates into a leaf store and renders the compact Live Activity Strip when connected & collapsed', async () => {
    vi.useFakeTimers();
    try {
      const { LiveAudioIo } = await import('../src/lib/live-control/audio-io.js');

      // 1. LiveAudioIo RMS throttling + immediate zeroing on mute / suppression / stop.
      let onAudioProcess: ((ev: { inputBuffer: { getChannelData: (i: number) => Float32Array } }) => void) | null = null;
      const origMedia = navigator.mediaDevices;
      const origAudioCtx = (window as unknown as { AudioContext?: unknown }).AudioContext;
      const fakeTrack = { stop: vi.fn() };
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [fakeTrack] }) },
      });
      let suppressed = false;
      class FakeCaptureCtx {
        state = 'running';
        sampleRate = 16_000;
        destination = {};
        createMediaStreamSource() { return { connect: () => {}, disconnect: () => {} }; }
        createScriptProcessor() {
          return {
            connect: () => {},
            disconnect: () => {},
            set onaudioprocess(fn: typeof onAudioProcess) { onAudioProcess = fn; },
            get onaudioprocess() { return onAudioProcess; },
          };
        }
        resume() { return Promise.resolve(); }
        close() { return Promise.resolve(); }
      }
      (window as unknown as { AudioContext: unknown }).AudioContext = FakeCaptureCtx;
      const levels: Array<[number, boolean]> = [];
      const audio = new LiveAudioIo();
      try {
        const started = await audio.startCapture({
          sampleRate: 16_000,
          encoding: 'float32le',
          shouldSuppressCapture: () => suppressed,
          onChunk: () => {},
          onInputLevel: (lvl, cap) => { levels.push([lvl, cap]); },
        });
        expect(started).toBe(true);
        const loud = new Float32Array(256).fill(0.2);
        onAudioProcess!({ inputBuffer: { getChannelData: () => loud } });
        expect(levels).toHaveLength(1);
        expect(levels[0]![1]).toBe(true);
        expect(levels[0]![0]).toBeGreaterThan(0.5);

        // Throttled within 100ms window.
        vi.advanceTimersByTime(50);
        onAudioProcess!({ inputBuffer: { getChannelData: () => loud } });
        expect(levels).toHaveLength(1);

        // Emits again after 100ms.
        vi.advanceTimersByTime(60);
        onAudioProcess!({ inputBuffer: { getChannelData: () => loud } });
        expect(levels).toHaveLength(2);

        // Echo suppression emits immediate zero without waiting for throttle.
        suppressed = true;
        onAudioProcess!({ inputBuffer: { getChannelData: () => loud } });
        expect(levels[levels.length - 1]).toEqual([0, false]);

        // Resume, then mute immediately zeroes.
        suppressed = false;
        vi.advanceTimersByTime(120);
        onAudioProcess!({ inputBuffer: { getChannelData: () => loud } });
        expect(levels[levels.length - 1]![1]).toBe(true);
        audio.setMuted(true);
        expect(levels[levels.length - 1]).toEqual([0, false]);

        audio.stopCapture();
        expect(fakeTrack.stop).toHaveBeenCalledTimes(1);
      } finally {
        audio.dispose();
        Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: origMedia });
        (window as unknown as { AudioContext?: unknown }).AudioContext = origAudioCtx;
      }

      // 2. Leaf store isolation: setMicLevel MUST NOT notify uiState subscribers.
      const uiListener = vi.fn();
      const unsubUi = liveControlFleetRegistry.subscribeState(uiListener);
      act(() => {
        liveControlFleetRegistry.setMicLevel(0.7, true);
      });
      expect(uiListener).not.toHaveBeenCalled();
      expect(liveControlFleetRegistry.getMicLevelSnapshot()).toEqual({ level: 0.7, capturing: true });
      unsubUi();

      // 3. Dock renders compact strip when connected & collapsed, hides on expand or disconnect.
      const { container } = render(<LiveControlHost />);
      act(() => {
        liveControlSessionHub.openDock('single');
        liveControlFleetRegistry.patchState({ connectionState: 'idle' });
      });
      expect(container.querySelector('.live-control-live-strip')).toBeNull();

      act(() => {
        liveControlFleetRegistry.patchState({ connectionState: 'connected' });
        liveControlFleetRegistry.setMicLevel(0.8, true);
      });
      expect(container.querySelector('.live-control-live-strip')).toBeTruthy();
      expect(container.querySelector('.live-control-mic-fill')?.getAttribute('style')).toContain('scaleX(0.800)');
      expect(container.querySelector('.live-control-live-action-pill')).toBeNull();

      // Live caption + action pill (ok and error states).
      act(() => {
        liveControlFleetRegistry.appendTranscript('assistant', 'Opening settings now', false);
        liveControlFleetRegistry.appendActionLog({
          tool: 'operate_machine',
          ok: true,
          summaryKey: 'live_control.log_action_ok',
          summaryParams: { actionKind: 'click', detail: '120,40', target: 'MacBook' },
        });
      });
      expect(container.querySelector('.live-control-live-text')?.textContent).toBe('Opening settings now');
      expect(container.querySelector('.live-control-live-action-pill')?.classList.contains('is-error')).toBe(false);

      act(() => {
        liveControlFleetRegistry.appendActionLog({
          tool: 'operate_machine',
          ok: false,
          summaryKey: 'live_control.log_action_fail',
          summaryParams: { actionKind: 'click', target: 'MacBook', error: 'target_offline' },
        });
      });
      expect(container.querySelector('.live-control-live-action-pill')?.classList.contains('is-error')).toBe(true);

      // Expanding full log drawer hides the collapsed strip.
      fireEvent.click(screen.getByRole('button', { name: 'Log' }));
      expect(container.querySelector('.live-control-live-strip')).toBeNull();

      // Collapsing restores it; mobile overflow button toggles secondary menu and closes on Log click.
      fireEvent.click(screen.getByRole('button', { name: 'Log' }));
      expect(container.querySelector('.live-control-live-strip')).toBeTruthy();
      const moreBtn = screen.getByRole('button', { name: 'More controls' });
      expect(moreBtn.getAttribute('aria-expanded')).toBe('false');
      expect(container.querySelector('.live-control-dock')?.classList.contains('is-mobile-menu-open')).toBe(false);
      fireEvent.click(moreBtn);
      expect(moreBtn.getAttribute('aria-expanded')).toBe('true');
      expect(container.querySelector('.live-control-dock')?.classList.contains('is-mobile-menu-open')).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: 'Log' }));
      expect(container.querySelector('.live-control-dock')?.classList.contains('is-mobile-menu-open')).toBe(false);
      fireEvent.click(screen.getByRole('button', { name: 'Log' }));
      act(() => {
        liveControlFleetRegistry.resetAccountState();
      });
      expect(liveControlFleetRegistry.getMicLevelSnapshot()).toEqual({ level: 0, capturing: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it('guards live activity strip flex sizing so long captions cannot shrink the action pill on desktop or mobile', () => {
    const css = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), '../src/styles/28-live-control.css'),
      'utf8',
    );
    const mobileIdx = css.indexOf('@media (max-width: 640px)');
    expect(mobileIdx).toBeGreaterThan(-1);
    const desktopCss = css.slice(0, mobileIdx);
    const mobileCss = css.slice(mobileIdx);

    const ruleBody = (src: string, selector: string): string => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const m = src.match(new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`));
      expect(m, `missing CSS rule for ${selector}`).toBeTruthy();
      return m![1]!;
    };

    const desktopCaption = ruleBody(desktopCss, '.live-control-live-caption');
    expect(desktopCaption).toMatch(/flex:\s*1 1 0\s*;/);
    expect(desktopCaption).toMatch(/min-width:\s*0\s*;/);

    const desktopText = ruleBody(desktopCss, '.live-control-live-text');
    expect(desktopText).toMatch(/flex:\s*1 1 0\s*;/);
    expect(desktopText).toMatch(/min-width:\s*0\s*;/);
    expect(desktopText).toMatch(/text-overflow:\s*ellipsis\s*;/);

    const desktopPill = ruleBody(desktopCss, '.live-control-live-action-pill');
    expect(desktopPill).toMatch(/flex:\s*0 0 auto\s*;/);
    expect(desktopPill).toMatch(/max-width:\s*260px\s*;/);

    const desktopSummary = ruleBody(desktopCss, '.live-control-live-action-summary');
    expect(desktopSummary).toMatch(/flex:\s*1 1 0\s*;/);
    expect(desktopSummary).toMatch(/min-width:\s*0\s*;/);
    expect(desktopSummary).toMatch(/text-overflow:\s*ellipsis\s*;/);

    const mobileCaption = ruleBody(mobileCss, '.live-control-live-caption');
    expect(mobileCaption).toMatch(/flex:\s*1 1 0\s*;/);
    expect(mobileCaption).toMatch(/min-width:\s*0\s*;/);

    const mobilePill = ruleBody(mobileCss, '.live-control-live-action-pill');
    expect(mobilePill).toMatch(/flex:\s*0 0 auto\s*;/);
    expect(mobilePill).toMatch(/max-width:\s*112px\s*;/);
  });
});
