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
import { liveControlSessionHub } from '../src/lib/live-control/session-hub.js';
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
});
