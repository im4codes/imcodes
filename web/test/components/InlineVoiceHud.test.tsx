/**
 * @vitest-environment jsdom
 */
import { h } from 'preact';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  computeInlineVoiceHudBars,
  createInlineVoiceHudLevelChannel,
  INLINE_VOICE_HUD_BAR_COUNT,
  INLINE_VOICE_HUD_BAR_MIN_HEIGHT_PX,
  INLINE_VOICE_HUD_LEVEL_MIN_INTERVAL_MS,
  InlineVoiceHud,
  PC_APP_VOICE_HUD_ROOT_ID,
} from '../../src/components/InlineVoiceHud.js';
import { GlobalInlineVoiceController } from '../../src/components/GlobalInlineVoiceController.js';
import { SessionControls } from '../../src/components/SessionControls.js';
import type { UseQuickDataResult } from '../../src/components/QuickInputPanel.js';
import * as VoiceInput from '../../src/components/VoiceInput.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (opts?.name) return `${key}:${String(opts.name)}`;
      return key;
    },
    i18n: { language: 'en', changeLanguage: vi.fn() },
  }),
}));

function fireFocusIn(el: Element): void {
  act(() => {
    el.dispatchEvent(new FocusEvent('focusin', { bubbles: true, composed: true }));
  });
}

const quickData: UseQuickDataResult = {
  data: { history: [], sessionHistory: {}, commands: [], phrases: [] },
  loaded: true,
  recordHistory: vi.fn(), addCommand: vi.fn(), addPhrase: vi.fn(),
  removeCommand: vi.fn(), removePhrase: vi.fn(), removeHistory: vi.fn(),
  removeSessionHistory: vi.fn(), clearHistory: vi.fn(), clearSessionHistory: vi.fn(),
};

function makeWs() {
  return {
    connected: true,
    sendSessionCommand: vi.fn(() => 'cmd-1'),
    sendSessionCommandUrgent: vi.fn(),
    send: vi.fn(),
    sendInput: vi.fn(),
    onMessage: vi.fn(() => () => {}),
    getDaemonCapabilitySnapshot: vi.fn(() => null),
    onDaemonCapabilitySnapshot: vi.fn(() => () => {}),
    isDaemonCapabilityStale: vi.fn(() => false),
  } as any;
}

describe('InlineVoiceHud', () => {
  afterEach(() => {
    cleanup();
    document.getElementById(PC_APP_VOICE_HUD_ROOT_ID)?.remove();
    vi.restoreAllMocks();
  });

  it('renders nothing when mode is hidden', () => {
    const { container } = render(<InlineVoiceHud mode="hidden" serviceLabel="Official" />);
    expect(container.querySelector('[data-testid="inline-voice-hud"]')).toBeNull();
  });

  it('renders unified bottom bar with glowing dot, localized label, 16 bars, and trailing service chip in listening mode', () => {
    const { getByTestId } = render(
      <InlineVoiceHud mode="listening" serviceLabel="Official" />,
    );
    const root = getByTestId('inline-voice-hud');
    expect(root.getAttribute('data-mode')).toBe('listening');
    expect(root.id).not.toBe(PC_APP_VOICE_HUD_ROOT_ID);

    const dot = getByTestId('inline-voice-hud-dot');
    expect(dot.classList.contains('is-listening')).toBe(true);

    const label = getByTestId('inline-voice-hud-label');
    expect(label.textContent).toBe('voice.hud_listening');
    expect(label.getAttribute('role')).toBe('status');

    const bars = getByTestId('inline-voice-hud-bars');
    expect(bars.classList.contains('is-active')).toBe(true);
    expect(bars.children).toHaveLength(INLINE_VOICE_HUD_BAR_COUNT);

    const chip = getByTestId('inline-voice-service-chip');
    expect(chip.textContent).toContain('Official');
    expect(root.lastElementChild).toBe(chip);
  });

  it('renders loading state with amber pulsing dot, voice-model-loading-chip testid, and resets bars', () => {
    let nowMs = 1000;
    const channel = createInlineVoiceHudLevelChannel(() => nowMs);
    const { getByTestId, rerender } = render(
      <InlineVoiceHud mode="listening" serviceLabel="Official" levelChannel={channel} />,
    );

    act(() => {
      channel.push(0.45);
    });
    const barsBefore = Array.from(getByTestId('inline-voice-hud-bars').children) as HTMLElement[];
    expect(parseInt(barsBefore[INLINE_VOICE_HUD_BAR_COUNT - 1]!.style.height, 10)).toBeGreaterThan(
      INLINE_VOICE_HUD_BAR_MIN_HEIGHT_PX,
    );

    rerender(<InlineVoiceHud mode="loading" serviceLabel="Official" levelChannel={channel} />);
    const root = getByTestId('inline-voice-hud');
    expect(root.getAttribute('data-mode')).toBe('loading');
    expect(getByTestId('inline-voice-hud-dot').classList.contains('is-listening')).toBe(false);
    expect(getByTestId('voice-model-loading-chip').textContent).toBe('voice.loading_model');
    expect(getByTestId('inline-voice-hud-bars').classList.contains('is-active')).toBe(false);
    for (const bar of Array.from(getByTestId('inline-voice-hud-bars').children) as HTMLElement[]) {
      expect(bar.style.height).toBe(`${INLINE_VOICE_HUD_BAR_MIN_HEIGHT_PX}px`);
      expect(bar.style.opacity).toBe('0.55');
    }
  });

  it('throttles level pushes at 66ms, animates rolling 16-bar DOM directly without parent re-renders, and normalizes quiet audio', () => {
    let nowMs = 100;
    const channel = createInlineVoiceHudLevelChannel(() => nowMs);
    let renderCount = 0;

    function Host() {
      renderCount += 1;
      return <InlineVoiceHud mode="listening" serviceLabel="Official" levelChannel={channel} />;
    }

    const { getByTestId } = render(<Host />);
    const initialRenders = renderCount;

    act(() => {
      channel.push(0.002); // below noise floor
      nowMs += 20;
      channel.push(0.9); // throttled (< 66ms)
    });
    const barNodes = Array.from(getByTestId('inline-voice-hud-bars').children) as HTMLElement[];
    expect(barNodes[INLINE_VOICE_HUD_BAR_COUNT - 1]!.style.height).toBe(
      `${INLINE_VOICE_HUD_BAR_MIN_HEIGHT_PX}px`,
    );

    act(() => {
      nowMs += INLINE_VOICE_HUD_LEVEL_MIN_INTERVAL_MS;
      channel.push(0.03); // quiet remote speech -> perceptually lifted above floor
    });
    const quietHeight = parseInt(barNodes[INLINE_VOICE_HUD_BAR_COUNT - 1]!.style.height, 10);
    expect(quietHeight).toBeGreaterThan(INLINE_VOICE_HUD_BAR_MIN_HEIGHT_PX);
    expect(barNodes[INLINE_VOICE_HUD_BAR_COUNT - 1]!.style.opacity).toBe('1');

    act(() => {
      nowMs += INLINE_VOICE_HUD_LEVEL_MIN_INTERVAL_MS;
      channel.push(0.8);
    });
    const loudHeight = parseInt(barNodes[INLINE_VOICE_HUD_BAR_COUNT - 1]!.style.height, 10);
    const shiftedPrevHeight = parseInt(barNodes[INLINE_VOICE_HUD_BAR_COUNT - 2]!.style.height, 10);
    expect(loudHeight).toBeGreaterThan(quietHeight);
    expect(shiftedPrevHeight).toBeGreaterThan(INLINE_VOICE_HUD_BAR_MIN_HEIGHT_PX);
    expect(renderCount).toBe(initialRenders);

    const bars = computeInlineVoiceHudBars(new Array(INLINE_VOICE_HUD_BAR_COUNT).fill(1), 1);
    expect(bars[7]!.heightPx).toBeGreaterThan(bars[0]!.heightPx);
  });

  it('animates bars when driven via level prop without a levelChannel', () => {
    const { getByTestId, rerender } = render(
      <InlineVoiceHud mode="listening" serviceLabel="Official" level={0} />,
    );
    const bars = Array.from(getByTestId('inline-voice-hud-bars').children) as HTMLElement[];
    expect(bars[INLINE_VOICE_HUD_BAR_COUNT - 1]!.style.height).toBe(
      `${INLINE_VOICE_HUD_BAR_MIN_HEIGHT_PX}px`,
    );

    rerender(<InlineVoiceHud mode="listening" serviceLabel="Official" level={0.6} />);
    expect(parseInt(bars[INLINE_VOICE_HUD_BAR_COUNT - 1]!.style.height, 10)).toBeGreaterThan(
      INLINE_VOICE_HUD_BAR_MIN_HEIGHT_PX,
    );
  });
});

describe('GlobalInlineVoiceController unified InlineVoiceHud integration', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  afterEach(() => {
    cleanup();
    document.getElementById(PC_APP_VOICE_HUD_ROOT_ID)?.remove();
    vi.restoreAllMocks();
  });

  it('shows InlineVoiceHud with live waveform and source chip, switches to loading, yields to PC App HUD, and cleans up on stop', async () => {
    let listeningCb: ((listening: boolean) => void) | null = null;
    let levelCb: ((level: number) => void) | null = null;
    let loadingCb: ((loading: boolean) => void) | null = null;
    let serviceCb: ((info: { kind: 'remote_http_asr'; label: string } | null) => void) | null = null;

    vi.spyOn(VoiceInput, 'isAvailable').mockReturnValue(true);
    vi.spyOn(VoiceInput, 'hasActiveVoiceSession').mockReturnValue(false);
    vi.spyOn(VoiceInput, 'needsPointerDownGesturePrime').mockReturnValue(false);
    vi.spyOn(VoiceInput, 'getActiveVoiceService').mockReturnValue(null);
    vi.spyOn(VoiceInput, 'subscribeActiveVoiceService').mockImplementation((cb) => {
      serviceCb = cb as typeof serviceCb;
      return () => {
        serviceCb = null;
      };
    });
    vi.spyOn(VoiceInput, 'startListening').mockImplementation(async (_onResult, onListening, _onError, opts) => {
      listeningCb = onListening;
      levelCb = opts?.onLevel ?? null;
      loadingCb = opts?.onModelLoading ?? null;
      serviceCb?.({ kind: 'remote_http_asr', label: 'Official' });
      onListening(true);
      return true;
    });
    vi.spyOn(VoiceInput, 'stopListening').mockImplementation(async () => {
      listeningCb?.(false);
      serviceCb?.(null);
      return '';
    });

    const textarea = document.createElement('textarea');
    vi.spyOn(textarea, 'getBoundingClientRect').mockReturnValue({
      top: 100,
      left: 50,
      right: 350,
      bottom: 200,
      width: 300,
      height: 100,
      x: 50,
      y: 100,
      toJSON: () => ({}),
    });
    document.body.appendChild(textarea);

    render(<GlobalInlineVoiceController />);
    fireFocusIn(textarea);

    const btn = await screen.findByTestId('global-inline-voice-btn');
    fireEvent.click(btn);

    const hud = await screen.findByTestId('inline-voice-hud');
    expect(hud.getAttribute('data-mode')).toBe('listening');
    expect(screen.getByTestId('inline-voice-hud-label').textContent).toBe('voice.hud_listening');
    expect(screen.getByTestId('inline-voice-hud-bars').children).toHaveLength(INLINE_VOICE_HUD_BAR_COUNT);
    expect(screen.getByTestId('inline-voice-service-chip').textContent).toContain('Official');

    // Push remote audio level and confirm 16-bar waveform animates.
    act(() => {
      levelCb?.(0.5);
    });
    const barNodes = Array.from(screen.getByTestId('inline-voice-hud-bars').children) as HTMLElement[];
    expect(parseInt(barNodes[INLINE_VOICE_HUD_BAR_COUNT - 1]!.style.height, 10)).toBeGreaterThan(
      INLINE_VOICE_HUD_BAR_MIN_HEIGHT_PX,
    );

    // Loading mode resets bars and displays voice-model-loading-chip.
    act(() => {
      loadingCb?.(true);
    });
    await waitFor(() => {
      expect(screen.getByTestId('inline-voice-hud').getAttribute('data-mode')).toBe('loading');
      expect(screen.getByTestId('voice-model-loading-chip').textContent).toBe('voice.loading_model');
    });
    expect(barNodes[INLINE_VOICE_HUD_BAR_COUNT - 1]!.style.height).toBe(
      `${INLINE_VOICE_HUD_BAR_MIN_HEIGHT_PX}px`,
    );

    act(() => {
      loadingCb?.(false);
    });
    await waitFor(() => {
      expect(screen.getByTestId('inline-voice-hud').getAttribute('data-mode')).toBe('listening');
    });

    // Inject visible PC App `#imcodes-voice-hud-root` -> Web HUD yields immediately with zero duplicates.
    const nativeHud = document.createElement('div');
    nativeHud.id = PC_APP_VOICE_HUD_ROOT_ID;
    nativeHud.setAttribute('aria-hidden', 'true');
    nativeHud.setAttribute('data-mode', 'listening');
    nativeHud.style.display = 'flex';
    document.body.appendChild(nativeHud);

    await waitFor(() => {
      expect(screen.queryByTestId('inline-voice-hud')).toBeNull();
      expect(nativeHud.querySelector('[data-testid="inline-voice-service-chip"]')).not.toBeNull();
    });

    // Stop dictation -> cleans up both HUD and portaled chip.
    fireEvent.click(btn);
    await waitFor(() => {
      expect(screen.queryByTestId('inline-voice-hud')).toBeNull();
      expect(nativeHud.querySelector('[data-testid="inline-voice-service-chip"]')).toBeNull();
    });
  });

  it('keeps InlineVoiceHud hidden while VoiceOverlay is present in the DOM', async () => {
    const overlay = document.createElement('div');
    overlay.className = 'voice-overlay';
    document.body.appendChild(overlay);

    vi.spyOn(VoiceInput, 'isAvailable').mockReturnValue(true);
    vi.spyOn(VoiceInput, 'hasActiveVoiceSession').mockReturnValue(false);
    vi.spyOn(VoiceInput, 'needsPointerDownGesturePrime').mockReturnValue(false);
    vi.spyOn(VoiceInput, 'getActiveVoiceService').mockReturnValue(null);
    vi.spyOn(VoiceInput, 'subscribeActiveVoiceService').mockReturnValue(() => {});

    const textarea = document.createElement('textarea');
    vi.spyOn(textarea, 'getBoundingClientRect').mockReturnValue({
      top: 100,
      left: 50,
      right: 350,
      bottom: 200,
      width: 300,
      height: 100,
      x: 50,
      y: 100,
      toJSON: () => ({}),
    });
    document.body.appendChild(textarea);

    render(<GlobalInlineVoiceController />);
    fireFocusIn(textarea);
    expect(screen.queryByTestId('inline-voice-hud')).toBeNull();
  });
});

describe('SessionControls unified InlineVoiceHud integration', () => {
  const originalInnerWidth = window.innerWidth;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    document.body.innerHTML = '';
    delete (globalThis as any).__IMCODES_PC_APP__;
    delete (globalThis as any).Capacitor;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });
  });

  afterEach(() => {
    cleanup();
    document.getElementById(PC_APP_VOICE_HUD_ROOT_ID)?.remove();
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: originalInnerWidth });
    vi.restoreAllMocks();
  });

  it('shows unified InlineVoiceHud with live 16-bar waveform for remote inline voice and yields cleanly when PC App HUD appears', async () => {
    let audioLevelCb: ((level: number) => void) | null = null;
    let modelLoadingCb: ((loading: boolean) => void) | null = null;
    let listeningCb: ((listening: boolean) => void) | null = null;
    let serviceCb: ((info: { kind: 'remote_http_asr'; label: string } | null) => void) | null = null;

    vi.spyOn(VoiceInput, 'isAvailable').mockReturnValue(true);
    vi.spyOn(VoiceInput, 'getActiveVoiceService').mockReturnValue({ kind: 'remote_http_asr', label: 'Official' } as any);
    vi.spyOn(VoiceInput, 'subscribeActiveVoiceService').mockImplementation((cb) => {
      serviceCb = cb as typeof serviceCb;
      return () => {
        serviceCb = null;
      };
    });
    vi.spyOn(VoiceInput, 'onAudioLevel').mockImplementation((cb) => {
      audioLevelCb = cb;
    });
    vi.spyOn(VoiceInput, 'onModelLoading').mockImplementation((cb) => {
      modelLoadingCb = cb;
    });
    vi.spyOn(VoiceInput, 'startListening').mockImplementation(async (_onPartial, onListening) => {
      listeningCb = onListening;
      serviceCb?.({ kind: 'remote_http_asr', label: 'Official' });
      onListening(true);
      return true;
    });
    vi.spyOn(VoiceInput, 'stopListening').mockImplementation(async () => {
      listeningCb?.(false);
      serviceCb?.(null);
      return '';
    });

    const { container } = render(
      <SessionControls
        ws={makeWs()}
        activeSession={{
          name: 'deck_app_brain',
          project: 'app',
          role: 'brain',
          state: 'idle',
          projectDir: '/work/app',
          agentType: 'claude-code',
        } as never}
        quickData={quickData}
        serverId="srv1"
        sessions={[]}
        subSessions={[]}
        onSend={vi.fn()}
      />,
    );

    const controlsWrapper = container.querySelector('.controls-wrapper') as HTMLElement;
    const composer = container.querySelector('[contenteditable="true"]') as HTMLElement;
    composer.focus();
    fireEvent.focus(composer);
    const micBtn = container.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement;
    expect(micBtn).not.toBeNull();
    fireEvent.click(micBtn);

    const hud = await screen.findByTestId('inline-voice-hud');
    expect(controlsWrapper.contains(hud)).toBe(true);
    expect(hud.getAttribute('data-mode')).toBe('listening');
    expect(screen.getByTestId('inline-voice-hud-label').textContent).toBe('voice.hud_listening');
    expect(screen.getByTestId('inline-voice-hud-bars').children).toHaveLength(INLINE_VOICE_HUD_BAR_COUNT);
    expect(screen.getByTestId('inline-voice-service-chip').textContent).toContain('Official');
    expect(screen.queryByTestId('voice-hud-sr-status')).toBeNull();

    // Audio levels drive the 16 bar heights directly.
    act(() => {
      audioLevelCb?.(0.5);
    });
    const barNodes = Array.from(screen.getByTestId('inline-voice-hud-bars').children) as HTMLElement[];
    expect(parseInt(barNodes[INLINE_VOICE_HUD_BAR_COUNT - 1]!.style.height, 10)).toBeGreaterThan(
      INLINE_VOICE_HUD_BAR_MIN_HEIGHT_PX,
    );

    // Loading state resets bars and exposes voice-model-loading-chip.
    act(() => {
      modelLoadingCb?.(true);
    });
    await waitFor(() => {
      expect(screen.getByTestId('inline-voice-hud').getAttribute('data-mode')).toBe('loading');
      expect(screen.getByTestId('voice-model-loading-chip').textContent).toBe('voice.loading_model');
    });
    expect(barNodes[INLINE_VOICE_HUD_BAR_COUNT - 1]!.style.height).toBe(
      `${INLINE_VOICE_HUD_BAR_MIN_HEIGHT_PX}px`,
    );

    act(() => {
      modelLoadingCb?.(false);
    });
    await waitFor(() => {
      expect(screen.getByTestId('inline-voice-hud').getAttribute('data-mode')).toBe('listening');
    });

    // Mid-session fallback to PC App local HUD: Web HUD yields immediately with zero duplicates.
    const nativeHud = document.createElement('div');
    nativeHud.id = PC_APP_VOICE_HUD_ROOT_ID;
    nativeHud.setAttribute('aria-hidden', 'true');
    nativeHud.setAttribute('data-mode', 'listening');
    nativeHud.style.display = 'flex';
    document.body.appendChild(nativeHud);

    await waitFor(() => {
      expect(screen.queryByTestId('inline-voice-hud')).toBeNull();
      expect(nativeHud.querySelector('[data-testid="inline-voice-service-chip"]')).not.toBeNull();
    });

    // Hiding native HUD restores the Web HUD cleanly.
    nativeHud.setAttribute('data-mode', 'hidden');
    nativeHud.style.display = 'none';
    await waitFor(() => {
      expect(screen.getByTestId('inline-voice-hud')).not.toBeNull();
      expect(nativeHud.querySelector('[data-testid="inline-voice-service-chip"]')).toBeNull();
    });

    // Stop inline voice cleans up HUD.
    fireEvent.click(micBtn);
    await waitFor(() => {
      expect(screen.queryByTestId('inline-voice-hud')).toBeNull();
    });
  });

  it('never flashes a duplicate Web HUD on the first frame when PC App #imcodes-voice-hud-root is already visible (listening and loading)', async () => {
    let listeningCb: ((listening: boolean) => void) | null = null;
    let modelLoadingCb: ((loading: boolean) => void) | null = null;
    let serviceCb: ((info: { kind: 'remote_http_asr'; label: string } | null) => void) | null = null;

    vi.spyOn(VoiceInput, 'isAvailable').mockReturnValue(true);
    vi.spyOn(VoiceInput, 'getActiveVoiceService').mockReturnValue({ kind: 'remote_http_asr', label: 'Official' });
    vi.spyOn(VoiceInput, 'subscribeActiveVoiceService').mockImplementation((cb) => {
      serviceCb = cb as typeof serviceCb;
      return () => {
        serviceCb = null;
      };
    });
    vi.spyOn(VoiceInput, 'onAudioLevel').mockImplementation(() => {});
    vi.spyOn(VoiceInput, 'onModelLoading').mockImplementation((cb) => {
      modelLoadingCb = cb;
    });
    vi.spyOn(VoiceInput, 'startListening').mockImplementation(async (_onPartial, onListening) => {
      listeningCb = onListening;
      serviceCb?.({ kind: 'remote_http_asr', label: 'Official' });
      onListening(true);
      return true;
    });
    vi.spyOn(VoiceInput, 'stopListening').mockImplementation(async () => {
      listeningCb?.(false);
      serviceCb?.(null);
      return '';
    });

    const nativeHud = document.createElement('div');
    nativeHud.id = PC_APP_VOICE_HUD_ROOT_ID;
    nativeHud.setAttribute('aria-hidden', 'true');
    nativeHud.setAttribute('data-mode', 'listening');
    nativeHud.style.display = 'flex';
    document.body.appendChild(nativeHud);

    const { container } = render(
      <SessionControls
        ws={makeWs()}
        activeSession={{
          name: 'deck_app_brain',
          project: 'app',
          role: 'brain',
          state: 'idle',
          projectDir: '/work/app',
          agentType: 'claude-code',
        } as never}
        quickData={quickData}
        serverId="srv1"
        sessions={[]}
        subSessions={[]}
        onSend={vi.fn()}
      />,
    );

    const composer = container.querySelector('[contenteditable="true"]') as HTMLElement;
    composer.focus();
    fireEvent.focus(composer);
    const micBtn = container.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement;

    // Check synchronously on the very first frame (no waitFor!).
    let sawDuplicateOnFirstFrame = false;
    await act(async () => {
      fireEvent.click(micBtn);
      await Promise.resolve();
      if (document.querySelector('[data-testid="inline-voice-hud"], .inline-voice-hud-bar')) {
        sawDuplicateOnFirstFrame = true;
      }
    });
    expect(sawDuplicateOnFirstFrame).toBe(false);
    expect(nativeHud.querySelector('[data-testid="inline-voice-service-chip"]')).not.toBeNull();
    expect(screen.getByTestId('voice-hud-sr-status').textContent).toContain('Official');

    // Switch native HUD to loading mode and activate loading -> still zero duplicate Web HUD or loading chip.
    nativeHud.setAttribute('data-mode', 'loading');
    act(() => {
      modelLoadingCb?.(true);
    });
    expect(document.querySelector('[data-testid="inline-voice-hud"], .inline-voice-hud-bar')).toBeNull();
    expect(screen.queryByTestId('voice-model-loading-chip')).toBeNull();
    expect(screen.getByTestId('voice-hud-sr-status').textContent).toContain('voice.loading_model');

    fireEvent.click(micBtn);
    await waitFor(() => {
      expect(nativeHud.querySelector('[data-testid="inline-voice-service-chip"]')).toBeNull();
    });
  });
});

describe('GlobalInlineVoiceController mutual-exclusion counterexamples', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  afterEach(() => {
    cleanup();
    document.getElementById(PC_APP_VOICE_HUD_ROOT_ID)?.remove();
    vi.restoreAllMocks();
  });

  function setupMockTextarea(): HTMLTextAreaElement {
    const textarea = document.createElement('textarea');
    vi.spyOn(textarea, 'getBoundingClientRect').mockReturnValue({
      top: 100,
      left: 50,
      right: 350,
      bottom: 200,
      width: 300,
      height: 100,
      x: 50,
      y: 100,
      toJSON: () => ({}),
    });
    document.body.appendChild(textarea);
    return textarea;
  }

  it('never flashes a duplicate Web HUD on the first frame when native #imcodes-voice-hud-root is already visible (listening and loading)', async () => {
    let listeningCb: ((listening: boolean) => void) | null = null;
    let loadingCb: ((loading: boolean) => void) | null = null;
    let serviceCb: ((info: { kind: 'remote_http_asr'; label: string } | null) => void) | null = null;

    vi.spyOn(VoiceInput, 'isAvailable').mockReturnValue(true);
    vi.spyOn(VoiceInput, 'hasActiveVoiceSession').mockReturnValue(false);
    vi.spyOn(VoiceInput, 'needsPointerDownGesturePrime').mockReturnValue(false);
    vi.spyOn(VoiceInput, 'getActiveVoiceService').mockReturnValue({ kind: 'remote_http_asr', label: 'Official' });
    vi.spyOn(VoiceInput, 'subscribeActiveVoiceService').mockImplementation((cb) => {
      serviceCb = cb as typeof serviceCb;
      return () => {
        serviceCb = null;
      };
    });
    vi.spyOn(VoiceInput, 'startListening').mockImplementation(async (_onResult, onListening, _onError, opts) => {
      listeningCb = onListening;
      loadingCb = opts?.onModelLoading ?? null;
      serviceCb?.({ kind: 'remote_http_asr', label: 'Official' });
      onListening(true);
      return true;
    });
    vi.spyOn(VoiceInput, 'stopListening').mockImplementation(async () => {
      listeningCb?.(false);
      serviceCb?.(null);
      return '';
    });

    const nativeHud = document.createElement('div');
    nativeHud.id = PC_APP_VOICE_HUD_ROOT_ID;
    nativeHud.setAttribute('aria-hidden', 'true');
    nativeHud.setAttribute('data-mode', 'listening');
    nativeHud.style.display = 'flex';
    document.body.appendChild(nativeHud);

    const textarea = setupMockTextarea();
    render(<GlobalInlineVoiceController />);
    fireFocusIn(textarea);
    const btn = await screen.findByTestId('global-inline-voice-btn');

    // Assert synchronously without waitFor: zero duplicate Web bars on frame 1!
    await act(async () => {
      fireEvent.click(btn);
      await Promise.resolve();
    });
    expect(document.querySelector('[data-testid="inline-voice-hud"]')).toBeNull();
    expect(document.querySelectorAll('.inline-voice-hud-bar')).toHaveLength(0);
    expect(nativeHud.querySelector('[data-testid="inline-voice-service-chip"]')).not.toBeNull();

    // Loading mode while native HUD is visible in loading mode -> still zero Web HUD bars or loading chip.
    nativeHud.setAttribute('data-mode', 'loading');
    act(() => {
      loadingCb?.(true);
    });
    expect(document.querySelector('[data-testid="inline-voice-hud"]')).toBeNull();
    expect(screen.queryByTestId('voice-model-loading-chip')).toBeNull();
    expect(screen.getByTestId('voice-hud-sr-status').textContent).toContain('voice.loading_model');

    fireEvent.click(btn);
    await waitFor(() => {
      expect(nativeHud.querySelector('[data-testid="inline-voice-service-chip"]')).toBeNull();
    });
  });

  it('suppresses InlineVoiceHud while .voice-hold-hud is visible (pre-existing ended phase and dynamic insertion) and only restores if still listening', async () => {
    let listeningCb: ((listening: boolean) => void) | null = null;
    let serviceCb: ((info: { kind: 'remote_http_asr'; label: string } | null) => void) | null = null;

    vi.spyOn(VoiceInput, 'isAvailable').mockReturnValue(true);
    vi.spyOn(VoiceInput, 'hasActiveVoiceSession').mockReturnValue(false);
    vi.spyOn(VoiceInput, 'needsPointerDownGesturePrime').mockReturnValue(false);
    vi.spyOn(VoiceInput, 'getActiveVoiceService').mockReturnValue({ kind: 'remote_http_asr', label: 'Official' });
    vi.spyOn(VoiceInput, 'subscribeActiveVoiceService').mockImplementation((cb) => {
      serviceCb = cb as typeof serviceCb;
      return () => {
        serviceCb = null;
      };
    });
    vi.spyOn(VoiceInput, 'startListening').mockImplementation(async (_onResult, onListening) => {
      listeningCb = onListening;
      serviceCb?.({ kind: 'remote_http_asr', label: 'Official' });
      onListening(true);
      return true;
    });
    vi.spyOn(VoiceInput, 'stopListening').mockImplementation(async () => {
      listeningCb?.(false);
      serviceCb?.(null);
      return '';
    });

    // Pre-existing .voice-hold-hud in ended phase (engine idle, HUD still visible).
    const holdHud = document.createElement('div');
    holdHud.className = 'voice-hold-hud';
    holdHud.setAttribute('data-phase', 'ended');
    document.body.appendChild(holdHud);

    const textarea = setupMockTextarea();
    render(<GlobalInlineVoiceController />);
    fireFocusIn(textarea);
    const btn = await screen.findByTestId('global-inline-voice-btn');

    await act(async () => {
      fireEvent.click(btn);
      await Promise.resolve();
    });
    expect(document.querySelector('[data-testid="inline-voice-hud"]')).toBeNull();
    expect(document.querySelectorAll('.inline-voice-hud-bar')).toHaveLength(0);

    // Removing .voice-hold-hud while still listening restores InlineVoiceHud.
    holdHud.remove();
    await waitFor(() => {
      expect(screen.getByTestId('inline-voice-hud')).not.toBeNull();
      expect(document.querySelectorAll('.inline-voice-hud-bar')).toHaveLength(INLINE_VOICE_HUD_BAR_COUNT);
    });

    // Dynamically inserting .voice-hold-hud mid-dictation hides InlineVoiceHud again.
    const holdHud2 = document.createElement('div');
    holdHud2.className = 'voice-hold-hud';
    holdHud2.setAttribute('data-phase', 'recording');
    document.body.appendChild(holdHud2);
    await waitFor(() => {
      expect(screen.queryByTestId('inline-voice-hud')).toBeNull();
      expect(document.querySelectorAll('.inline-voice-hud-bar')).toHaveLength(0);
    });

    // Stop dictation, then remove .voice-hold-hud -> must stay hidden.
    fireEvent.click(btn);
    holdHud2.remove();
    await waitFor(() => {
      expect(screen.queryByTestId('inline-voice-hud')).toBeNull();
      expect(document.querySelectorAll('.inline-voice-hud-bar')).toHaveLength(0);
    });
  });
});
