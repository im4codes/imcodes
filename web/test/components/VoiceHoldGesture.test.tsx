/**
 * @vitest-environment jsdom
 */
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/preact';

const voiceMock = vi.hoisted(() => ({
  partialHandler: null as ((partial: string) => void) | null,
  listeningHandler: null as ((listening: boolean) => void) | null,
  errorHandler: null as ((error: string) => void) | null,
  levelHandler: null as ((level: number) => void) | null,
  modelLoadingHandler: null as ((loading: boolean, variant?: string) => void) | null,
  activeService: null as { kind: string; label?: string; isFallback?: boolean } | null,
  serviceListeners: new Set<(info: { kind: string; label?: string; isFallback?: boolean } | null) => void>(),
  isAvailable: vi.fn(() => true),
  isCapacitorNative: vi.fn(() => false),
  isNativeMicPermissionKnownGranted: vi.fn(() => true),
  ensureNativeMicPermissionForHold: vi.fn(async () => ({ granted: true, prompted: false })),
  needsPointerDownGesturePrime: vi.fn(() => false),
  needsComposerHoldGesturePrime: vi.fn<() => boolean>(() => voiceMock.needsPointerDownGesturePrime()),
  needsNonBlockingComposerPointerDownPrime: vi.fn<() => boolean>(() => voiceMock.needsPointerDownGesturePrime()),
  primeVoiceGesture: vi.fn(() => true),
  cancelVoiceGesturePrime: vi.fn(),
  canOpenNativeAppSettings: vi.fn(() => false),
  openNativeAppSettings: vi.fn(async () => true),
  prewarm: vi.fn(async () => {}),
  startListening: vi.fn(),
  stopListening: vi.fn(),
  onAudioLevel: vi.fn(),
  onModelLoading: vi.fn(),
  setActiveService(info: { kind: string; label?: string; isFallback?: boolean } | null) {
    voiceMock.activeService = info;
    for (const fn of [...voiceMock.serviceListeners]) fn(info);
  },
}));

const overlaySpy = vi.hoisted(() => ({
  lastProps: null as Record<string, any> | null,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'zh-CN' },
  }),
}));

vi.mock('../../src/components/VoiceOverlay.js', () => ({
  VoiceOverlay: (props: Record<string, any>) => {
    overlaySpy.lastProps = props;
    if (!props.open) return null;
    return (
      <div
        class="mock-voice-overlay"
        data-initial-text={props.initialText ?? ''}
        data-auto-start={String(props.autoStartListening ?? true)}
      />
    );
  },
}));

vi.mock('../../src/components/VoiceInput.js', () => ({
  isAvailable: () => voiceMock.isAvailable(),
  isCapacitorNative: () => voiceMock.isCapacitorNative(),
  isNativeMicPermissionKnownGranted: () => voiceMock.isNativeMicPermissionKnownGranted(),
  ensureNativeMicPermissionForHold: () => voiceMock.ensureNativeMicPermissionForHold(),
  needsPointerDownGesturePrime: () => voiceMock.needsPointerDownGesturePrime(),
  needsComposerHoldGesturePrime: () => voiceMock.needsComposerHoldGesturePrime(),
  needsNonBlockingComposerPointerDownPrime: () => voiceMock.needsNonBlockingComposerPointerDownPrime(),
  primeVoiceGesture: (opts?: unknown) => voiceMock.primeVoiceGesture(opts),
  cancelVoiceGesturePrime: () => voiceMock.cancelVoiceGesturePrime(),
  canOpenNativeAppSettings: () => voiceMock.canOpenNativeAppSettings(),
  openNativeAppSettings: () => voiceMock.openNativeAppSettings(),
  prewarm: (...args: unknown[]) => voiceMock.prewarm(...args),
  startListening: (...args: unknown[]) => voiceMock.startListening(...args),
  stopListening: (...args: unknown[]) => voiceMock.stopListening(...args),
  onAudioLevel: (cb: ((level: number) => void) | null) => {
    voiceMock.levelHandler = cb;
    voiceMock.onAudioLevel(cb);
  },
  onModelLoading: (cb: ((loading: boolean, variant?: string) => void) | null) => {
    voiceMock.modelLoadingHandler = cb;
    voiceMock.onModelLoading(cb);
  },
  getActiveVoiceService: () => voiceMock.activeService,
  subscribeActiveVoiceService: (cb: (info: { kind: string; label?: string; isFallback?: boolean } | null) => void) => {
    voiceMock.serviceListeners.add(cb);
    return () => {
      voiceMock.serviceListeners.delete(cb);
    };
  },
}));

vi.mock('../../src/components/AtPicker.js', () => ({
  AtPicker: ({ onSelectAllConfig, p2pConfig }: {
    onSelectAllConfig?: (config: unknown, rounds: number, modeOverride?: string) => void;
    p2pConfig?: Record<string, unknown>;
  }) => (
    onSelectAllConfig ? (
      <button onClick={() => onSelectAllConfig(p2pConfig ?? { sessions: {} }, 1, 'audit>review>plan')}>
        mock-select-all-combo
      </button>
    ) : null
  ),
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
  const actual = await importOriginal<typeof import('../../src/hooks/useMachines.js')>();
  return {
    ...actual,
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

vi.mock('../../src/api.js', async (importOriginal) => ({
  ApiError: (await importOriginal<typeof import('../../src/api.js')>()).ApiError,
  uploadFile: vi.fn(),
  deleteAttachment: vi.fn().mockResolvedValue(undefined),
  fetchSessionSupervisorDefaults: vi.fn().mockResolvedValue(null),
  saveSessionSupervisorDefaults: vi.fn().mockResolvedValue({}),
  getUserPref: vi.fn().mockResolvedValue(null),
  saveUserPref: vi.fn().mockResolvedValue(undefined),
  onUserPrefChanged: vi.fn(() => () => {}),
  apiFetch: vi.fn().mockResolvedValue({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] } }),
}));

import { getUserPref, uploadFile } from '../../src/api.js';
import {
  SessionControls,
  VOICE_HOLD_COMPOSER_CLEARANCE_GAP_PX,
  computeVoiceHoldBottomClearancePx,
} from '../../src/components/SessionControls.js';
import { focusComposerElement } from '../../src/util/composer-focus.js';
import { applyUiScale } from '../../src/ui-scale.js';
import type { SessionInfo } from '../../src/types.js';

const uploadFileMock = vi.mocked(uploadFile);
const getUserPrefMock = vi.mocked(getUserPref);

/** jsdom 28 drops non-standard `-webkit-user-modify` from `cssstyle`, keeping only `style.webkitUserModify`. */
function readInlineWebkitUserModify(el: HTMLElement): string {
  const style = el.style as CSSStyleDeclaration & { webkitUserModify?: string };
  return style.getPropertyValue('-webkit-user-modify') || style.webkitUserModify || '';
}

const makeSession = (overrides?: Partial<SessionInfo>): SessionInfo => ({
  name: 'deck_main',
  project: 'main',
  role: 'main',
  agentType: 'claude-code-sdk',
  state: 'idle',
  runtimeType: 'transport',
  projectDir: '/tmp/project',
  ...overrides,
});

const makeQuickData = () => ({
  data: { history: [], sessionHistory: {}, commands: [], phrases: [] },
  loaded: true,
  recordHistory: vi.fn(),
  addCommand: vi.fn(),
  addPhrase: vi.fn(),
  removeCommand: vi.fn(),
  removePhrase: vi.fn(),
  removeHistory: vi.fn(),
  removeSessionHistory: vi.fn(),
  clearHistory: vi.fn(),
  clearSessionHistory: vi.fn(),
});

function dispatchPointer(el: Element, type: string, clientX: number, clientY = 500, pointerId = 1): boolean {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, { clientX, clientY, pointerId, button: 0 });
  return fireEvent(el, event);
}

describe('Mobile composer hold-to-talk & 3-zone gesture HUD', () => {
  const vibrate = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    sessionStorage.clear();
    localStorage.clear();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
    Object.defineProperty(navigator, 'vibrate', { configurable: true, value: vibrate });
    vibrate.mockReset();
    overlaySpy.lastProps = null;
    voiceMock.partialHandler = null;
    voiceMock.listeningHandler = null;
    voiceMock.errorHandler = null;
    voiceMock.levelHandler = null;
    voiceMock.modelLoadingHandler = null;
    voiceMock.activeService = null;
    voiceMock.serviceListeners.clear();
    voiceMock.isAvailable.mockReturnValue(true);
    voiceMock.isCapacitorNative.mockReset().mockReturnValue(false);
    voiceMock.isNativeMicPermissionKnownGranted.mockReset().mockReturnValue(true);
    voiceMock.ensureNativeMicPermissionForHold.mockReset().mockResolvedValue({ granted: true, prompted: false });
    voiceMock.needsPointerDownGesturePrime.mockReset().mockReturnValue(false);
    voiceMock.needsComposerHoldGesturePrime
      .mockReset()
      .mockImplementation(() => voiceMock.needsPointerDownGesturePrime());
    voiceMock.needsNonBlockingComposerPointerDownPrime
      .mockReset()
      .mockImplementation(() => voiceMock.needsPointerDownGesturePrime());
    voiceMock.primeVoiceGesture.mockReset().mockReturnValue(true);
    voiceMock.cancelVoiceGesturePrime.mockReset();
    voiceMock.canOpenNativeAppSettings.mockReset().mockReturnValue(false);
    voiceMock.openNativeAppSettings.mockReset().mockResolvedValue(true);
    voiceMock.startListening.mockReset().mockImplementation(async (
      onResult: (partial: string) => void,
      onListeningChange?: (listening: boolean) => void,
      onError?: (error: string) => void,
    ) => {
      voiceMock.partialHandler = onResult;
      voiceMock.listeningHandler = onListeningChange ?? null;
      voiceMock.errorHandler = onError ?? null;
      onListeningChange?.(true);
      return true;
    });
    voiceMock.stopListening.mockReset().mockResolvedValue(undefined);
    voiceMock.prewarm.mockReset().mockResolvedValue(undefined);
    voiceMock.onAudioLevel.mockReset();
    uploadFileMock.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('short tap (<240ms, both quick <50ms and realistic 140ms mobile tap, unfocused and focused) focuses composer input for keyboard typing without starting voice recording', async () => {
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

    const input = document.querySelector('.controls-input') as HTMLElement;
    const composer = document.querySelector('.controls-composer') as HTMLElement;
    expect(document.activeElement).not.toBe(input);

    // Unfocused mobile voice-ready input starts contenteditable="false" to block iOS UIKit magnifying loupe.
    expect(input.getAttribute('contenteditable')).toBe('false');
    // Must not call preventDefault on pointerdown so iOS/Android tap-to-open-IME still fires natively.
    expect(dispatchPointer(input, 'pointerdown', 180)).toBe(true);
    expect(composer.classList.contains('controls-composer-voice-pending')).toBe(true);
    expect(input.style.userSelect).toBe('none');
    expect(input.getAttribute('contenteditable')).toBe('false');

    // Quick <50ms tap focuses composer cleanly without triggering voice capture.
    await vi.advanceTimersByTimeAsync(25);
    dispatchPointer(input, 'pointerup', 180);

    expect(voiceMock.startListening).not.toHaveBeenCalled();
    expect(document.querySelector('.voice-hold-hud')).toBeNull();
    expect(document.activeElement).toBe(input);
    expect(composer.classList.contains('controls-composer-voice-pending')).toBe(false);
    expect(input.getAttribute('contenteditable')).toBe('true');
    expect(input.style.userSelect).toBe('');

    // Already-focused 95ms mobile tap keeps editable focus & never triggers voice capture.
    expect(dispatchPointer(input, 'pointerdown', 180, 500, 2)).toBe(true);
    await vi.advanceTimersByTimeAsync(95);
    dispatchPointer(input, 'pointerup', 180, 500, 2);
    expect(voiceMock.startListening).not.toHaveBeenCalled();
    expect(document.querySelector('.voice-hold-hud')).toBeNull();
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute('contenteditable')).toBe('true');
    expect(input.style.userSelect).toBe('');

    // Blurring returns unfocused mobile voice-ready composer to contenteditable="false".
    fireEvent.blur(input);
    expect(input.getAttribute('contenteditable')).toBe('false');

    // Realistic 140ms mobile single tap on unfocused composer opens typing mode cleanly without false-triggering voice.
    expect(dispatchPointer(input, 'pointerdown', 180, 500, 3)).toBe(true);
    await vi.advanceTimersByTimeAsync(140);
    dispatchPointer(input, 'pointerup', 180, 500, 3);
    expect(voiceMock.startListening).not.toHaveBeenCalled();
    expect(document.querySelector('.voice-hold-hud')).toBeNull();
    expect(document.activeElement).toBe(input);
    expect(composer.classList.contains('controls-composer-voice-pending')).toBe(false);
    expect(input.getAttribute('contenteditable')).toBe('true');
    expect(input.style.userSelect).toBe('');
  });

  it('shields composer focus from stale compatibility mousedown after a touch short tap while allowing genuine subsequent taps', async () => {
    const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    render(
      <div>
        <div class="chat-view" tabIndex={-1}>messages</div>
        <SessionControls
          ws={ws}
          activeSession={makeSession()}
          quickData={makeQuickData()}
          sessions={[]}
          subSessions={[]}
          serverId="srv-1"
        />
      </div>,
    );

    const chatView = document.querySelector('.chat-view') as HTMLElement;
    const input = document.querySelector('.controls-input') as HTMLElement;

    const down = new Event('pointerdown', { bubbles: true, cancelable: true });
    Object.assign(down, { clientX: 180, clientY: 500, pointerId: 1, button: 0, pointerType: 'touch' });
    fireEvent(input, down);

    await vi.advanceTimersByTimeAsync(25);

    const up = new Event('pointerup', { bubbles: true, cancelable: true });
    Object.assign(up, { clientX: 180, clientY: 500, pointerId: 1, button: 0, pointerType: 'touch' });
    fireEvent(input, up);
    expect(document.activeElement).toBe(input);

    // Delayed compatibility mousedown landing on sibling .chat-view after layout expansion is prevented
    const compatDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    expect(fireEvent(chatView, compatDown)).toBe(false);
    expect(compatDown.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(input);

    // Positive control: a fresh genuine interaction (pointerdown before mousedown) disarms the shield
    const secondDown = new Event('pointerdown', { bubbles: true, cancelable: true });
    Object.assign(secondDown, { clientX: 180, clientY: 500, pointerId: 2, button: 0, pointerType: 'touch' });
    fireEvent(input, secondDown);
    await vi.advanceTimersByTimeAsync(25);
    input.blur();
    const secondUp = new Event('pointerup', { bubbles: true, cancelable: true });
    Object.assign(secondUp, { clientX: 180, clientY: 500, pointerId: 2, button: 0, pointerType: 'touch' });
    fireEvent(input, secondUp);

    const nextTapPointerDown = new Event('pointerdown', { bubbles: true, cancelable: true });
    Object.assign(nextTapPointerDown, { clientX: 100, clientY: 100, pointerId: 3, button: 0, pointerType: 'touch' });
    fireEvent(chatView, nextTapPointerDown);
    const genuineMouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    expect(fireEvent(chatView, genuineMouseDown)).toBe(true);
    expect(genuineMouseDown.defaultPrevented).toBe(false);
  });

  it('holds 240ms -> vibrates & suppresses iOS loupe/keyboard -> shows borderless diffused aurora HUD with 28 waveform capsules -> releases in center to auto-send', async () => {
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

    const input = document.querySelector('.controls-input') as HTMLElement;
    const composer = document.querySelector('.controls-composer') as HTMLElement;
    expect(voiceMock.prewarm).toHaveBeenCalledWith({ requestPermission: false });
    dispatchPointer(input, 'pointerdown', 180);

    // Not triggered at 349ms; still pending with selection/callout lock (keeps slow taps safe)
    await vi.advanceTimersByTimeAsync(349);
    expect(voiceMock.startListening).not.toHaveBeenCalled();
    expect(composer.classList.contains('controls-composer-voice-pending')).toBe(true);
    expect(composer.classList.contains('controls-composer-voice-holding')).toBe(false);

    // Triggers exactly at 350ms (+1ms) on unfocused composer
    await vi.advanceTimersByTimeAsync(1);

    expect(vibrate).toHaveBeenCalledWith(20);
    expect(document.activeElement).not.toBe(input);
    expect(voiceMock.startListening).toHaveBeenCalledTimes(1);
    expect(composer.classList.contains('controls-composer-voice-pending')).toBe(false);
    expect(composer.classList.contains('controls-composer-voice-holding')).toBe(true);
    expect(input.getAttribute('contenteditable')).toBe('false');

    // HUD shows borderless diffused atmosphere + aurora layers + 28 waveform capsules + 3 borderless zone cues (no SVG fan boxes)
    const hud = document.querySelector('.voice-hold-hud') as HTMLElement;
    expect(hud).not.toBeNull();
    expect(hud.getAttribute('data-zone')).toBe('send');
    expect(hud.style.getPropertyValue('--voice-slide-x')).toBe('0px');
    expect(hud.querySelector('.voice-hold-hud-atmosphere')).not.toBeNull();
    expect(hud.querySelector('.voice-hold-hud-aurora')).not.toBeNull();
    expect(hud.querySelector('.voice-hold-hud-aurora-core')).not.toBeNull();
    expect(hud.querySelector('.voice-hold-hud-transcript-stage .voice-hold-hud-transcript')).not.toBeNull();
    expect(hud.querySelector('.voice-hold-hud-card .voice-hold-hud-transcript')).toBeNull();
    expect(hud.querySelector('.voice-hold-hud-grid')).toBeNull();
    expect(hud.querySelector('.voice-hold-fan-svg')).toBeNull();
    expect(hud.querySelector('.voice-hold-fan-sector')).toBeNull();
    expect(hud.querySelector('.voice-status-dot.voice-status-dot-active')).not.toBeNull();
    expect(hud.querySelectorAll('.voice-hold-hud-waveform .voice-hold-hud-bar')).toHaveLength(28);
    expect(hud.querySelectorAll('.voice-hold-hud-zones [data-zone-target]')).toHaveLength(3);
    expect(hud.querySelector('.voice-hold-zone-cancel svg')).not.toBeNull();
    expect(hud.querySelector('.voice-hold-zone-send svg')).not.toBeNull();
    expect(hud.querySelector('.voice-hold-zone-edit svg')).not.toBeNull();
    expect(hud.querySelector('.voice-hold-zone-send.is-active')).not.toBeNull();
    expect(hud.textContent).toContain('voice.slide_left_cancel');
    expect(hud.textContent).toContain('voice.release_to_send');
    expect(hud.textContent).toContain('voice.slide_right_edit');
    expect(hud.textContent).toContain('voice.listening');
    expect(hud.textContent).toContain('voice.speak_now');

    voiceMock.levelHandler?.(0.4);
    voiceMock.partialHandler?.('你好 IM.codes');
    await vi.advanceTimersByTimeAsync(0);
    expect(hud.textContent).toContain('voice.recognizing');
    const transcriptEl = document.querySelector('.voice-hold-hud-transcript') as HTMLElement;
    expect(transcriptEl.textContent).toBe('你好 IM.codes');
    expect(transcriptEl.querySelector('.voice-streaming-robot-cursor')).not.toBeNull();

    // Release in center zone drains stopListening, animates drop-into-composer, and sends, returning unfocused composer to contenteditable="false"
    voiceMock.stopListening.mockImplementationOnce(async () => {
      voiceMock.partialHandler?.('你好 IM.codes 最终');
    });
    dispatchPointer(input, 'pointerup', 180);
    await vi.advanceTimersByTimeAsync(300);

    expect(voiceMock.stopListening).toHaveBeenCalledTimes(1);
    expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
      text: '你好 IM.codes 最终',
    }));
    expect(document.querySelector('.voice-hold-hud')).toBeNull();
    expect(composer.classList.contains('controls-composer-voice-holding')).toBe(false);
    expect(input.getAttribute('contenteditable')).toBe('false');
    expect(input.style.userSelect).toBe('');
  });

  it('holds 240ms -> slides left into cancel zone -> highlights red & discards recording on release', async () => {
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

    const input = document.querySelector('.controls-input') as HTMLElement;
    dispatchPointer(input, 'pointerdown', 200);
    await vi.advanceTimersByTimeAsync(350);

    voiceMock.partialHandler?.('誤って話した内容');
    dispatchPointer(input, 'pointermove', 130); // dx = -70 <= -44 (left cancel zone)
    await vi.advanceTimersByTimeAsync(0);

    const hud = document.querySelector('.voice-hold-hud') as HTMLElement;
    expect(hud.getAttribute('data-zone')).toBe('cancel');
    expect(hud.style.getPropertyValue('--voice-slide-x')).toBe('-70px');
    expect(document.querySelector('.voice-hold-zone-cancel')?.classList.contains('is-active')).toBe(true);
    expect(document.querySelector('.voice-hold-hud-active-hint')?.textContent).toBe('voice.release_to_cancel');

    dispatchPointer(input, 'pointerup', 130);
    await vi.advanceTimersByTimeAsync(0);

    expect(voiceMock.stopListening).toHaveBeenCalledTimes(1);
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
    expect(document.querySelector('.mock-voice-overlay')).toBeNull();
    expect(input.getAttribute('contenteditable')).toBe('false');
  });

  it('holds 240ms -> slides right into edit zone -> highlights blue & opens VoiceOverlay in edit mode on release', async () => {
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

    const input = document.querySelector('.controls-input') as HTMLElement;
    dispatchPointer(input, 'pointerdown', 160);
    await vi.advanceTimersByTimeAsync(350);

    voiceMock.partialHandler?.('需要二次修改的文字');
    dispatchPointer(input, 'pointermove', 230); // dx = +70 >= +44 (right edit zone)
    await vi.advanceTimersByTimeAsync(0);

    const hud = document.querySelector('.voice-hold-hud') as HTMLElement;
    expect(hud.getAttribute('data-zone')).toBe('edit');
    expect(hud.style.getPropertyValue('--voice-slide-x')).toBe('70px');
    expect(document.querySelector('.voice-hold-zone-edit')?.classList.contains('is-active')).toBe(true);
    expect(document.querySelector('.voice-hold-hud-active-hint')?.textContent).toBe('voice.release_to_edit');

    dispatchPointer(input, 'pointerup', 230);
    await vi.advanceTimersByTimeAsync(0);

    expect(voiceMock.stopListening).toHaveBeenCalledTimes(1);
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();

    const overlay = document.querySelector('.mock-voice-overlay') as HTMLElement;
    expect(overlay).not.toBeNull();
    expect(overlay.getAttribute('data-initial-text')).toBe('需要二次修改的文字');
    expect(overlay.getAttribute('data-auto-start')).toBe('false');
    expect(input.getAttribute('contenteditable')).toBe('false');
  });

  it('failed microphone start shows localized error banner and never sends existing unsent draft on release', async () => {
    voiceMock.startListening.mockImplementation(async (_r, _l, onError) => {
      onError?.('permission_denied');
      return false;
    });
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

    const input = document.querySelector('.controls-input') as HTMLElement;
    input.textContent = 'existing unsent draft';
    fireEvent.input(input);

    dispatchPointer(input, 'pointerdown', 180);
    await vi.advanceTimersByTimeAsync(350);
    dispatchPointer(input, 'pointerup', 180);
    await vi.advanceTimersByTimeAsync(0);

    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
    expect(document.querySelector('.voice-hold-error-banner')?.textContent).toContain('voice.mic_permission_failed');
    expect(input.textContent).toBe('existing unsent draft');
  });

  it('Android first-time hold requests mic permission without failing on OS pointercancel, then records cleanly once granted and shows Open Settings if denied', async () => {
    let resolvePerm!: (val: { granted: boolean; prompted: boolean }) => void;
    voiceMock.isCapacitorNative.mockReturnValue(true);
    let knownGranted = false;
    voiceMock.isNativeMicPermissionKnownGranted.mockImplementation(() => knownGranted);
    voiceMock.canOpenNativeAppSettings.mockReturnValue(true);
    voiceMock.ensureNativeMicPermissionForHold.mockImplementationOnce(
      () => new Promise((resolve) => { resolvePerm = resolve; }),
    );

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

    const input = document.querySelector('.controls-input') as HTMLElement;
    dispatchPointer(input, 'pointerdown', 180);
    await vi.advanceTimersByTimeAsync(350);

    expect(voiceMock.ensureNativeMicPermissionForHold).toHaveBeenCalledOnce();
    expect(voiceMock.startListening).not.toHaveBeenCalled();

    // Android permission dialog opens -> WebView fires pointercancel while awaiting OS prompt.
    dispatchPointer(input, 'pointercancel', 180);
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('.voice-hold-error-banner')).toBeNull();
    expect(voiceMock.stopListening).not.toHaveBeenCalled();

    // User taps Allow -> settles cleanly with no error banner.
    knownGranted = true;
    resolvePerm({ granted: true, prompted: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('.voice-hold-error-banner')).toBeNull();
    expect(document.querySelector('.voice-hold-hud')).toBeNull();
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();

    // Subsequent hold starts immediately with zero permission prompt.
    input.blur();
    fireEvent.blur(input);
    await vi.advanceTimersByTimeAsync(0);
    dispatchPointer(input, 'pointerdown', 180, 500, 2);
    await vi.advanceTimersByTimeAsync(350);
    expect(voiceMock.startListening).toHaveBeenCalledOnce();
    dispatchPointer(input, 'pointerup', 180, 500, 2);
    await vi.advanceTimersByTimeAsync(0);

    // If user denies permission -> shows mic_permission_failed banner + Open Settings button.
    knownGranted = false;
    voiceMock.ensureNativeMicPermissionForHold.mockResolvedValueOnce({ granted: false, prompted: true });
    input.blur();
    fireEvent.blur(input);
    await vi.advanceTimersByTimeAsync(0);
    dispatchPointer(input, 'pointerdown', 180, 500, 3);
    await vi.advanceTimersByTimeAsync(350);
    await vi.advanceTimersByTimeAsync(0);

    const banner = document.querySelector('.voice-hold-error-banner');
    expect(banner?.textContent).toContain('voice.mic_permission_failed');
    const settingsBtn = document.querySelector('[data-testid="voice-hold-open-settings-btn"]') as HTMLButtonElement;
    expect(settingsBtn).toBeTruthy();
    fireEvent.click(settingsBtn);
    expect(voiceMock.openNativeAppSettings).toHaveBeenCalledOnce();
  });

  it('a new hold while stopListening is draining cannot discard or overwrite the prior hold final tail', async () => {
    let releaseDrain!: () => void;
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

    const input = document.querySelector('.controls-input') as HTMLElement;
    dispatchPointer(input, 'pointerdown', 180);
    await vi.advanceTimersByTimeAsync(350);

    const firstResult = voiceMock.partialHandler!;
    firstResult('first partial');
    voiceMock.stopListening.mockImplementationOnce(async () => {
      await new Promise<void>((r) => { releaseDrain = r; });
      firstResult('first final tail');
    });

    dispatchPointer(input, 'pointerup', 180);
    await vi.advanceTimersByTimeAsync(0);

    // Attempt another hold while the first stop is still draining: rescues partial into composer and starts fresh immediately!
    dispatchPointer(input, 'pointerdown', 180);
    await vi.advanceTimersByTimeAsync(350);
    expect(voiceMock.startListening).toHaveBeenCalledTimes(2);
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();

    releaseDrain();
    await vi.advanceTimersByTimeAsync(300);
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();

    // New hold finishes and sends cleanly with rescued + new speech
    voiceMock.partialHandler?.('second phrase');
    dispatchPointer(input, 'pointerup', 180);
    await vi.advanceTimersByTimeAsync(300);
    expect(ws.sendSessionCommand).toHaveBeenCalledTimes(1);
    expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
      text: expect.stringContaining('second phrase'),
    }));
  });

  it('unmount invalidates a pending stop drain instead of sending after leaving the composer', async () => {
    let releaseDrain!: () => void;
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
    dispatchPointer(input, 'pointerdown', 180);
    await vi.advanceTimersByTimeAsync(350);
    voiceMock.partialHandler?.('do not send after leaving');
    voiceMock.stopListening.mockImplementationOnce(() => new Promise<void>((r) => { releaseDrain = r; }));

    dispatchPointer(input, 'pointerup', 180);
    await vi.advanceTimersByTimeAsync(0);

    view.unmount();
    releaseDrain();
    await vi.advanceTimersByTimeAsync(0);

    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
  });

  it('releasing during pending native start requests stop without waiting for the start promise', async () => {
    let release!: (ok: boolean) => void;
    voiceMock.startListening.mockImplementationOnce(() => new Promise<boolean>((r) => { release = r; }));
    voiceMock.stopListening.mockImplementationOnce(async () => {
      release(false);
    });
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

    const input = document.querySelector('.controls-input') as HTMLElement;
    dispatchPointer(input, 'pointerdown', 180);
    await vi.advanceTimersByTimeAsync(350);
    dispatchPointer(input, 'pointerup', 180);
    await vi.advanceTimersByTimeAsync(0);

    try {
      expect(voiceMock.stopListening).toHaveBeenCalledTimes(1);
      expect(ws.sendSessionCommand).not.toHaveBeenCalled();
    } finally {
      release(false);
      await vi.advanceTimersByTimeAsync(0);
    }

    // Holding while focused after fallback stays native; blurring back enables subsequent hold cleanly
    dispatchPointer(input, 'pointerdown', 180);
    await vi.advanceTimersByTimeAsync(350);
    expect(voiceMock.startListening).toHaveBeenCalledTimes(1);
    dispatchPointer(input, 'pointerup', 180);
    await vi.advanceTimersByTimeAsync(0);

    input.blur();
    fireEvent.blur(input);
    await vi.advanceTimersByTimeAsync(100);

    // Subsequent hold after aborted pending start still works cleanly once unfocused
    dispatchPointer(input, 'pointerdown', 180);
    await vi.advanceTimersByTimeAsync(350);
    expect(voiceMock.startListening).toHaveBeenCalledTimes(2);
  });

  it('failed start followed by cancel movement releases the transaction so a new hold can start', async () => {
    voiceMock.startListening.mockResolvedValueOnce(false);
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

    const input = document.querySelector('.controls-input') as HTMLElement;
    dispatchPointer(input, 'pointerdown', 180);
    await vi.advanceTimersByTimeAsync(350);
    dispatchPointer(input, 'pointermove', 90);
    dispatchPointer(input, 'pointerup', 90);
    await vi.advanceTimersByTimeAsync(0);

    // Pre-recording failure focused composer; blur back to voice-ready before starting a new hold
    input.blur();
    fireEvent.blur(input);
    await vi.advanceTimersByTimeAsync(100);

    dispatchPointer(input, 'pointerdown', 180);
    await vi.advanceTimersByTimeAsync(350);

    expect(voiceMock.startListening).toHaveBeenCalledTimes(2);
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
  });

  it('runtime recognitionError joins stopListening drain before releasing hold transaction so retry release never leaves microphone active', async () => {
    let releaseOldStop!: () => void;
    const oldStop = new Promise<void>((r) => { releaseOldStop = r; });
    let activeListening = false;
    voiceMock.startListening.mockImplementation(async (
      onResult: (partial: string) => void,
      onListeningChange?: (listening: boolean) => void,
      onError?: (error: string) => void,
    ) => {
      voiceMock.partialHandler = onResult;
      voiceMock.listeningHandler = onListeningChange ?? null;
      voiceMock.errorHandler = onError ?? null;
      activeListening = true;
      onListeningChange?.(true);
      return true;
    });
    voiceMock.stopListening
      .mockImplementationOnce(async () => {
        await oldStop;
        activeListening = false;
      })
      .mockImplementation(async () => {
        activeListening = false;
      });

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

    const input = document.querySelector('.controls-input') as HTMLElement;
    dispatchPointer(input, 'pointerdown', 180);
    await vi.advanceTimersByTimeAsync(350);
    expect(voiceMock.startListening).toHaveBeenCalledTimes(1);

    // Runtime error during active hold triggers failTransaction -> finalizeVoiceHold('failed')
    voiceMock.errorHandler?.('decoder interrupted');
    dispatchPointer(input, 'pointerup', 180);
    await vi.advanceTimersByTimeAsync(0);
    expect(voiceMock.stopListening).toHaveBeenCalledTimes(1);

    // Retry hold starts immediately without waiting behind hung stop ACK
    dispatchPointer(input, 'pointerdown', 180);
    await vi.advanceTimersByTimeAsync(350);
    expect(voiceMock.startListening).toHaveBeenCalledTimes(2);
    dispatchPointer(input, 'pointerup', 180);
    await vi.advanceTimersByTimeAsync(0);

    releaseOldStop();
    await vi.advanceTimersByTimeAsync(0);
    expect(activeListening).toBe(false);

    // After old error drain completes and composer returns to unfocused voice-ready, a fresh hold can start and stop cleanly
    input.blur();
    fireEvent.blur(input);
    await vi.advanceTimersByTimeAsync(100);
    dispatchPointer(input, 'pointerdown', 180);
    await vi.advanceTimersByTimeAsync(350);
    expect(voiceMock.startListening).toHaveBeenCalledTimes(3);
    dispatchPointer(input, 'pointerup', 180);
    await vi.advanceTimersByTimeAsync(0);
    expect(activeListening).toBe(false);
  });

  it('uses mobile voice hold placeholder and controls-composer-voice-ready only when mobile + connected + VoiceInput available', () => {
    const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    const { rerender } = render(
      <SessionControls
        ws={ws}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );

    const mobileInput = document.querySelector('.controls-input') as HTMLElement;
    const mobileComposer = document.querySelector('.controls-composer') as HTMLElement;
    expect(mobileInput.getAttribute('data-placeholder')).toBe('session.send_placeholder_mobile_voice');
    expect(mobileComposer.classList.contains('controls-composer-voice-ready')).toBe(true);

    // Non-voice mobile fallback keeps session.send_placeholder and omits voice-ready
    voiceMock.isAvailable.mockReturnValue(false);
    rerender(
      <SessionControls
        ws={{ ...ws, connected: true }}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );
    expect(document.querySelector('.controls-input')?.getAttribute('data-placeholder')).toBe('session.send_placeholder');
    expect(document.querySelector('.controls-composer')?.classList.contains('controls-composer-voice-ready')).toBe(false);

    // Disconnected mobile shows send_queued and omits voice-ready
    voiceMock.isAvailable.mockReturnValue(true);
    rerender(
      <SessionControls
        ws={{ ...ws, connected: false }}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );
    expect(document.querySelector('.controls-input')?.getAttribute('data-placeholder')).toBe('session.send_queued');
    expect(document.querySelector('.controls-composer')?.classList.contains('controls-composer-voice-ready')).toBe(false);

    // Desktop layout keeps desktop shortcuts placeholder and never marks voice-ready or starts 240ms voice hold
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
    rerender(
      <SessionControls
        ws={{ ...ws, connected: true }}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );
    const desktopInput = document.querySelector('.controls-input') as HTMLElement;
    expect(desktopInput.getAttribute('data-placeholder')).toBe('session.send_placeholder_desktop_shortcuts');
    expect(document.querySelector('.controls-composer')?.classList.contains('controls-composer-voice-ready')).toBe(false);
    dispatchPointer(desktopInput, 'pointerdown', 180);
    vi.advanceTimersByTime(300);
    expect(voiceMock.startListening).not.toHaveBeenCalled();
  });

  it('suppresses selectstart and contextmenu during pending/active hold, ignores lostpointercapture via window tracking, and restores cleanly on pointercancel and unmount', async () => {
    const removeAllRanges = vi.fn();
    const origGetSelection = window.getSelection;
    Object.defineProperty(window, 'getSelection', {
      configurable: true,
      value: () => ({ removeAllRanges }),
    });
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

      const input = document.querySelector('.controls-input') as HTMLElement;

      // Short tap: pending suppresses selectstart/contextmenu and sets inline -webkit-user-modify: read-only, then release transitions to contenteditable="true" + focus and clears lock
      dispatchPointer(input, 'pointerdown', 180);
      expect(readInlineWebkitUserModify(input)).toBe('read-only');
      const pendingSelect = new Event('selectstart', { bubbles: true, cancelable: true });
      const pendingMenu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      expect(fireEvent(input, pendingSelect)).toBe(false);
      expect(fireEvent(input, pendingMenu)).toBe(false);

      await vi.advanceTimersByTimeAsync(25);
      dispatchPointer(input, 'pointerup', 180);
      await vi.advanceTimersByTimeAsync(0);
      expect(input.getAttribute('contenteditable')).toBe('true');
      expect(input.style.userSelect).toBe('');
      expect(readInlineWebkitUserModify(input)).toBe('');
      expect(fireEvent(input, new Event('selectstart', { bubbles: true, cancelable: true }))).toBe(true);
      expect(fireEvent(input, new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))).toBe(true);
      fireEvent.blur(input);
      expect(input.getAttribute('contenteditable')).toBe('false');

      // Failed mic start clears inline lock, shows error, and guarantees click-to-type fallback (contenteditable="true" + focused)
      voiceMock.startListening.mockResolvedValueOnce(false);
      dispatchPointer(input, 'pointerdown', 180);
      await vi.advanceTimersByTimeAsync(350);
      await vi.advanceTimersByTimeAsync(0);
      expect(input.getAttribute('contenteditable')).toBe('true');
      expect(document.activeElement).toBe(input);
      expect(input.style.userSelect).toBe('');
      expect(readInlineWebkitUserModify(input)).toBe('');
      fireEvent.blur(input);
      expect(input.getAttribute('contenteditable')).toBe('false');

      // Active hold suppresses selectstart/contextmenu, sets inline read-only, prevents touchmove pan, then pointercancel restores cleanly
      dispatchPointer(input, 'pointerdown', 180);
      await vi.advanceTimersByTimeAsync(350);
      expect(removeAllRanges).toHaveBeenCalled();
      expect(input.getAttribute('contenteditable')).toBe('false');
      expect(readInlineWebkitUserModify(input)).toBe('read-only');
      expect(fireEvent(input, new Event('selectstart', { bubbles: true, cancelable: true }))).toBe(false);
      expect(fireEvent(input, new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))).toBe(false);
      const activeTouchMove = new Event('touchmove', { bubbles: true, cancelable: true });
      window.dispatchEvent(activeTouchMove);
      expect(activeTouchMove.defaultPrevented).toBe(true);

      dispatchPointer(input, 'pointercancel', 180);
      await vi.advanceTimersByTimeAsync(0);
      expect(input.getAttribute('contenteditable')).toBe('false');
      expect(input.style.userSelect).toBe('');
      expect(readInlineWebkitUserModify(input)).toBe('');

      // lostpointercapture during active hold MUST NOT cancel; window pointermove + pointerup finish cleanly
      dispatchPointer(input, 'pointerdown', 180);
      await vi.advanceTimersByTimeAsync(350);
      expect(input.getAttribute('contenteditable')).toBe('false');
      expect(document.querySelector('.voice-hold-hud')).not.toBeNull();
      const stopCallsBeforeLost = voiceMock.stopListening.mock.calls.length;
      dispatchPointer(input, 'lostpointercapture', 180);
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('.voice-hold-hud')).not.toBeNull();
      expect(voiceMock.stopListening).toHaveBeenCalledTimes(stopCallsBeforeLost);

      voiceMock.partialHandler?.('Window slide text');
      const winMove = new Event('pointermove', { bubbles: true, cancelable: true });
      Object.assign(winMove, { clientX: 250, clientY: 500, pointerId: 1 });
      window.dispatchEvent(winMove);
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('.voice-hold-hud')?.getAttribute('data-zone')).toBe('edit');

      const winUp = new Event('pointerup', { bubbles: true, cancelable: true });
      Object.assign(winUp, { clientX: 250, clientY: 500, pointerId: 1 });
      window.dispatchEvent(winUp);
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('.voice-hold-hud')).toBeNull();
      expect(document.querySelector('.mock-voice-overlay')?.getAttribute('data-initial-text')).toBe('Window slide text');
      // After release, window touchmove listener is cleaned up and no longer blocks scrolling.
      const idleTouchMove = new Event('touchmove', { bubbles: true, cancelable: true });
      window.dispatchEvent(idleTouchMove);
      expect(idleTouchMove.defaultPrevented).toBe(false);
    } finally {
      Object.defineProperty(window, 'getSelection', { configurable: true, value: origGetSelection });
    }
  });

  it('restores contenteditable and inline touch lock when unmounted mid-drain', async () => {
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
    let releaseDrain!: () => void;
    voiceMock.stopListening.mockImplementationOnce(() => new Promise<void>((r) => { releaseDrain = r; }));
    dispatchPointer(input, 'pointerdown', 180);
    await vi.advanceTimersByTimeAsync(350);
    dispatchPointer(input, 'pointerup', 180);
    await vi.advanceTimersByTimeAsync(0);
    view.unmount();
    expect(input.getAttribute('contenteditable')).toBe('true');
    expect(input.style.userSelect).toBe('');
    expect(readInlineWebkitUserModify(input)).toBe('');
    releaseDrain();
    await vi.advanceTimersByTimeAsync(0);
  });

  it('tracks ±44px zone boundaries, clamps --voice-slide-x to ±84px, and auto-scrolls transcript on growth', async () => {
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

    const input = document.querySelector('.controls-input') as HTMLElement;
    dispatchPointer(input, 'pointerdown', 200);
    await vi.advanceTimersByTimeAsync(350);

    const hud = document.querySelector('.voice-hold-hud') as HTMLElement;
    const transcript = document.querySelector('.voice-hold-hud-transcript') as HTMLElement;
    Object.defineProperty(transcript, 'scrollHeight', { configurable: true, value: 420 });

    voiceMock.partialHandler?.('Line 1\nLine 2\nLine 3\nLine 4\nLine 5');
    await vi.advanceTimersByTimeAsync(0);
    expect(transcript.scrollTop).toBe(420);

    // -43 stays in send zone, -44 flips to cancel, -150 clamps --voice-slide-x to -84px
    dispatchPointer(input, 'pointermove', 157);
    await vi.advanceTimersByTimeAsync(0);
    expect(hud.getAttribute('data-zone')).toBe('send');
    expect(hud.style.getPropertyValue('--voice-slide-x')).toBe('-43px');

    dispatchPointer(input, 'pointermove', 156);
    await vi.advanceTimersByTimeAsync(0);
    expect(hud.getAttribute('data-zone')).toBe('cancel');
    expect(hud.style.getPropertyValue('--voice-slide-x')).toBe('-44px');

    dispatchPointer(input, 'pointermove', 50);
    await vi.advanceTimersByTimeAsync(0);
    expect(hud.getAttribute('data-zone')).toBe('cancel');
    expect(hud.style.getPropertyValue('--voice-slide-x')).toBe('-84px');

    // +43 stays in send zone, +44 flips to edit, +180 clamps --voice-slide-x to 84px
    dispatchPointer(input, 'pointermove', 243);
    await vi.advanceTimersByTimeAsync(0);
    expect(hud.getAttribute('data-zone')).toBe('send');
    expect(hud.style.getPropertyValue('--voice-slide-x')).toBe('43px');

    dispatchPointer(input, 'pointermove', 244);
    await vi.advanceTimersByTimeAsync(0);
    expect(hud.getAttribute('data-zone')).toBe('edit');
    expect(hud.style.getPropertyValue('--voice-slide-x')).toBe('44px');

    dispatchPointer(input, 'pointermove', 380);
    await vi.advanceTimersByTimeAsync(0);
    expect(hud.getAttribute('data-zone')).toBe('edit');
    expect(hud.style.getPropertyValue('--voice-slide-x')).toBe('84px');

    dispatchPointer(input, 'pointerup', 380);
    await vi.advanceTimersByTimeAsync(0);
  });

  it('provides non-empty mobile voice placeholder and clean slide zone labels across all 7 locales', () => {
    const localesDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/i18n/locales');
    for (const locale of ['en', 'es', 'ja', 'ko', 'ru', 'zh-CN', 'zh-TW']) {
      const data = JSON.parse(readFileSync(resolve(localesDir, `${locale}.json`), 'utf8')) as {
        session: Record<string, string>;
        voice: Record<string, string>;
      };
      expect(typeof data.session.send_placeholder_mobile_voice).toBe('string');
      expect(data.session.send_placeholder_mobile_voice.trim().length).toBeGreaterThan(0);
      expect(data.session.send_placeholder_mobile_voice).not.toContain('·');
      expect(data.voice.slide_left_cancel.trim().length).toBeGreaterThan(0);
      expect(data.voice.slide_right_edit.trim().length).toBeGreaterThan(0);
      expect(data.voice.slide_left_cancel).not.toContain('👈');
      expect(data.voice.slide_right_edit).not.toContain('👉');
    }
  });

  it('portals .voice-hold-hud directly to document.body outside .controls stacking context', async () => {
    const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    const view = render(
      <div class="subcard">
        <div class="controls-wrapper">
          <SessionControls
            ws={ws}
            activeSession={makeSession()}
            quickData={makeQuickData()}
            sessions={[]}
            subSessions={[]}
            serverId="srv-1"
          />
        </div>
      </div>,
    );

    const input = view.container.querySelector('.controls-input') as HTMLElement;
    dispatchPointer(input, 'pointerdown', 200);
    await vi.advanceTimersByTimeAsync(350);

    const hud = document.body.querySelector(':scope > .voice-hold-hud') as HTMLElement | null;
    expect(hud).not.toBeNull();
    expect(hud?.parentElement).toBe(document.body);
    expect(view.container.querySelector('.controls .voice-hold-hud')).toBeNull();
    expect(view.container.querySelector('.voice-hold-hud')).toBeNull();

    dispatchPointer(input, 'pointermove', 50);
    await vi.advanceTimersByTimeAsync(0);
    dispatchPointer(input, 'pointerup', 50);
    await vi.advanceTimersByTimeAsync(0);
    expect(document.body.querySelector('.voice-hold-hud')).toBeNull();
  });

  it('uses distinct emerald-green aurora palette for edit zone contrasting send (blue) and cancel (red)', () => {
    const stylesPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/styles.css');
    const css = readFileSync(stylesPath, 'utf8');
    const readRule = (selector: string): string => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
      expect(match, `missing CSS rule for ${selector}`).not.toBeNull();
      return match![1];
    };

    const atmosphere = readRule('.voice-hold-hud-zone-edit .voice-hold-hud-atmosphere');
    expect(atmosphere).toContain('rgba(6, 42, 28');
    expect(atmosphere).toContain('rgba(16, 118, 76');

    const aurora = readRule('.voice-hold-hud-zone-edit .voice-hold-hud-aurora');
    expect(aurora).toContain('rgba(16, 185, 129');
    expect(aurora).toContain('rgba(110, 231, 183');
    expect(aurora).not.toContain('99, 102, 241');
    expect(aurora).not.toContain('59, 130, 246');

    const auroraCore = readRule('.voice-hold-hud-zone-edit .voice-hold-hud-aurora-core');
    expect(auroraCore).toContain('rgba(52, 211, 153');

    const bar = readRule('.voice-hold-hud-zone-edit .voice-hold-hud-bar');
    expect(bar).toContain('rgba(110, 231, 183');

    const activeHint = readRule('.voice-hold-hud-active-hint.is-edit');
    expect(activeHint).toContain('#a7f3d0');

    const zoneEdit = readRule('.voice-hold-zone-edit');
    expect(zoneEdit).toContain('rgba(167, 243, 208');

    const zoneEditActive = readRule('.voice-hold-zone-edit.is-active');
    expect(zoneEditActive).toContain('rgba(16, 185, 129');
    expect(zoneEditActive).toContain('rgba(52, 211, 153');
  });

  it('rescues partial transcript + baseText into composer on mid-hold error and stop drain timeout without auto-sending or double-restoring', async () => {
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

    const input = document.querySelector('.controls-input') as HTMLElement;
    input.textContent = 'Fix bug:';
    fireEvent.input(input);
    input.blur();

    // 1. Mid-hold error rescues baseText + spoken transcript directly into composer
    dispatchPointer(input, 'pointerdown', 180);
    await vi.advanceTimersByTimeAsync(350);
    voiceMock.partialHandler?.('check auth flow');
    await vi.advanceTimersByTimeAsync(0);
    voiceMock.errorHandler?.('provider_offline');
    await vi.advanceTimersByTimeAsync(0);

    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
    expect(input.textContent).toBe('Fix bug: check auth flow');
    expect(document.querySelector('.voice-hold-hud')).toBeNull();

    // 2. Late error during post-release drain rescues transcript into composer (never wipes or auto-sends)
    input.textContent = '';
    fireEvent.input(input);
    input.blur();

    let resolveStop!: () => void;
    voiceMock.stopListening.mockImplementationOnce(() => new Promise<void>((res) => {
      resolveStop = res;
    }));
    dispatchPointer(input, 'pointerdown', 180);
    await vi.advanceTimersByTimeAsync(350);
    voiceMock.partialHandler?.('late drain speech');
    await vi.advanceTimersByTimeAsync(0);
    dispatchPointer(input, 'pointerup', 180);
    await vi.advanceTimersByTimeAsync(0);
    voiceMock.errorHandler?.('stop_drain_timeout');
    resolveStop();
    await vi.advanceTimersByTimeAsync(50);

    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
    expect(input.textContent).toBe('late drain speech');
    expect(document.querySelector('.voice-hold-hud')).toBeNull();

    // 3. Hung stop drain exceeding VOICE_HOLD_FAILED_DRAIN_TIMEOUT_MS still rescues once without double-restore
    input.textContent = '';
    fireEvent.input(input);
    input.blur();
    voiceMock.stopListening.mockImplementationOnce(() => new Promise<void>(() => {}));
    dispatchPointer(input, 'pointerdown', 180);
    await vi.advanceTimersByTimeAsync(350);
    voiceMock.partialHandler?.('stuck stop speech');
    await vi.advanceTimersByTimeAsync(0);
    voiceMock.errorHandler?.('network_timeout');
    await vi.advanceTimersByTimeAsync(2600);

    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
    expect(input.textContent).toBe('stuck stop speech');
    expect(document.querySelector('.voice-hold-hud')).toBeNull();
  });

  describe('recovering interrupted voice holds', () => {
    afterEach(() => {
      // Hidden/pagehide also suspend the shared upload lifecycle.
      fireEvent(window, new Event('pageshow'));
    });

    function renderHold() {
      const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) };
      render(
        <SessionControls ws={ws as never} activeSession={makeSession()} quickData={makeQuickData()}
          sessions={[]} subSessions={[]} serverId="srv-1" />,
      );
      const input = document.querySelector<HTMLElement>('.controls-input')!;
      return { input, send: ws.sendSessionCommand };
    }

    it.each(['send', 'edit'] as const)('rescues the draft when the %s drain never settles', async (outcome) => {
      const { input, send } = renderHold();
      const unfinished = Promise.withResolvers<boolean>();
      if (outcome === 'edit') {
        voiceMock.startListening.mockImplementationOnce((onResult, onListeningChange) => {
          voiceMock.partialHandler = onResult;
          onListeningChange?.(true);
          return unfinished.promise;
        });
      } else {
        voiceMock.stopListening.mockReturnValueOnce(unfinished.promise.then(() => {}));
      }

      dispatchPointer(input, 'pointerdown', 180);
      await vi.advanceTimersByTimeAsync(350);
      const oldResult = voiceMock.partialHandler!;
      oldResult('recover this');
      if (outcome === 'edit') dispatchPointer(input, 'pointermove', 260);
      dispatchPointer(input, 'pointerup', outcome === 'edit' ? 260 : 180);
      await vi.advanceTimersByTimeAsync(16_000);
      expect(document.querySelector('.voice-hold-hud')?.getAttribute('data-phase')).toBe('draining');

      await vi.advanceTimersByTimeAsync(14_000);
      expect(document.querySelector('.voice-hold-hud')).toBeNull();
      expect(input.textContent).toBe('recover this');
      expect(voiceMock.stopListening).toHaveBeenLastCalledWith({ abort: true });
      expect(send).not.toHaveBeenCalled();
      expect(document.querySelector('.mock-voice-overlay')).toBeNull();

      dispatchPointer(input, 'pointerdown', 180);
      await vi.advanceTimersByTimeAsync(350);
      expect(voiceMock.startListening).toHaveBeenCalledTimes(2);
      oldResult('stale result');
      unfinished.resolve(true);
      await vi.advanceTimersByTimeAsync(300);
      expect(document.querySelector('.voice-hold-hud')).not.toBeNull();
      expect(input.textContent).toBe('recover this');
      expect(send).not.toHaveBeenCalled();
    });

    it('releases an orphaned drain on a new primary tap before its timeout', async () => {
      const { input, send } = renderHold();
      const firstStop = Promise.withResolvers<void>();
      voiceMock.stopListening.mockReturnValueOnce(firstStop.promise);
      dispatchPointer(input, 'pointerdown', 180);
      await vi.advanceTimersByTimeAsync(350);
      voiceMock.partialHandler?.('first hold');
      dispatchPointer(input, 'pointerup', 180);
      await vi.advanceTimersByTimeAsync(29_000);
      expect(document.querySelector('.voice-hold-hud')).not.toBeNull();

      dispatchPointer(input, 'pointerdown', 180, 500, 2);
      expect(document.querySelector('.voice-hold-hud')).toBeNull();
      expect(input.textContent).toBe('first hold');
      expect(voiceMock.stopListening).toHaveBeenLastCalledWith({ abort: true });
      await vi.advanceTimersByTimeAsync(350);
      expect(voiceMock.startListening).toHaveBeenCalledTimes(2);
      firstStop.reject(new Error('late stop failure'));
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('.voice-hold-hud')).not.toBeNull();
      expect(send).not.toHaveBeenCalled();
    });

    it.each([
      ['visibilitychange', 'recording'], ['pagehide', 'draining'], ['blur', 'draining'],
      ['pointercancel', 'recording'], ['touchend', 'recording'], ['touchcancel', 'recording'],
      ['close', 'recording'], ['close', 'draining'],
    ] as const)('rescues recognized text on %s while %s', async (eventName, phase) => {
      const { input, send } = renderHold();
      const touchEnd = () => fireEvent(window, Object.assign(
        new Event(eventName, { cancelable: true }), { touches: [] },
      ));
      if (eventName === 'touchend' || eventName === 'touchcancel') {
        expect(touchEnd()).toBe(true);
        expect(voiceMock.stopListening).not.toHaveBeenCalled();
      }
      dispatchPointer(input, 'pointerdown', 180);
      await vi.advanceTimersByTimeAsync(350);
      voiceMock.partialHandler?.('keep my speech');
      if (phase === 'draining') {
        voiceMock.stopListening.mockReturnValueOnce(new Promise(() => {}));
        dispatchPointer(input, 'pointerup', 180);
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('.voice-hold-hud')?.getAttribute('data-phase')).toBe(phase);

      if (eventName === 'visibilitychange') {
        const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
        try { fireEvent(document, new Event(eventName)); } finally { visibility.mockRestore(); }
      } else if (eventName === 'close') {
        fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));
      } else if (eventName === 'pointercancel') {
        dispatchPointer(input, eventName, 180);
      } else if (eventName === 'touchend' || eventName === 'touchcancel') {
        touchEnd();
      } else {
        fireEvent(window, new Event(eventName));
      }
      await vi.advanceTimersByTimeAsync(32);
      expect(document.querySelector('.voice-hold-hud')).toBeNull();
      expect(input.textContent).toBe('keep my speech');
      expect(voiceMock.stopListening).toHaveBeenLastCalledWith({ abort: true });
      expect(send).not.toHaveBeenCalled();
    });

    it('still sends once when a normal pointer release follows touchend', async () => {
      const { input, send } = renderHold();
      dispatchPointer(input, 'pointerdown', 180);
      await vi.advanceTimersByTimeAsync(350);
      voiceMock.partialHandler?.('normal release');
      fireEvent(window, Object.assign(new Event('touchend'), { touches: [] }));
      dispatchPointer(input, 'pointerup', 180);
      await vi.advanceTimersByTimeAsync(350);
      expect(voiceMock.stopListening).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith('send', expect.objectContaining({ text: 'normal release' }));
    });
  });

  it('preserves baseText on empty failure, keeps discarding on explicit cancel, and skips rescue after session switch', async () => {
    const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    const view = render(
      <SessionControls
        ws={ws}
        activeSession={makeSession({ name: 'session-a' })}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );

    const input = document.querySelector('.controls-input') as HTMLElement;

    // 1. Explicit slide-to-cancel MUST still discard spoken words
    dispatchPointer(input, 'pointerdown', 200);
    await vi.advanceTimersByTimeAsync(350);
    voiceMock.partialHandler?.('discard canceled speech');
    dispatchPointer(input, 'pointermove', 130); // left cancel zone
    await vi.advanceTimersByTimeAsync(0);
    dispatchPointer(input, 'pointerup', 130);
    await vi.advanceTimersByTimeAsync(0);

    expect(input.textContent).toBe('');
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();

    // 2. Empty speech + failed start preserves existing composer draft
    input.textContent = 'keep existing draft';
    fireEvent.input(input);
    input.blur();
    dispatchPointer(input, 'pointerdown', 200);
    await vi.advanceTimersByTimeAsync(350);
    voiceMock.errorHandler?.('permission_denied');
    await vi.advanceTimersByTimeAsync(0);

    expect(input.textContent).toBe('keep existing draft');

    // 3. Session switch before error must NOT write prior session speech into new session composer
    input.textContent = '';
    fireEvent.input(input);
    input.blur();
    dispatchPointer(input, 'pointerdown', 200);
    await vi.advanceTimersByTimeAsync(350);
    voiceMock.partialHandler?.('session a speech');
    await vi.advanceTimersByTimeAsync(0);

    view.rerender(
      <SessionControls
        ws={ws}
        activeSession={makeSession({ name: 'session-b' })}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );
    await vi.advanceTimersByTimeAsync(0);
    voiceMock.errorHandler?.('provider_offline');
    await vi.advanceTimersByTimeAsync(0);

    expect((document.querySelector('.controls-input') as HTMLElement).textContent).toBe('');
  });

  it('rescues baseText + spoken transcript into composer once when VoiceInput.stopListening rejects', async () => {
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

    const input = document.querySelector('.controls-input') as HTMLElement;
    input.textContent = 'Draft:';
    fireEvent.input(input);
    input.blur();

    voiceMock.stopListening.mockRejectedValueOnce(new Error('native_stop_rejected'));
    dispatchPointer(input, 'pointerdown', 180);
    await vi.advanceTimersByTimeAsync(350);
    voiceMock.partialHandler?.('partial spoken words');
    await vi.advanceTimersByTimeAsync(0);
    dispatchPointer(input, 'pointerup', 180);
    await vi.advanceTimersByTimeAsync(250);

    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
    expect(input.textContent).toBe('Draft: partial spoken words');
    expect(document.querySelector('.voice-hold-hud')).toBeNull();
  });

  it('disables animations/transitions under prefers-reduced-motion, fits all 7 locales safely, and stacks above isolated session activity strips in chromium', { timeout: 60000 }, async () => {
    vi.useRealTimers();
    const require = createRequire(import.meta.url);
    const browserType = (require('playwright') as typeof import('playwright')).chromium;
    if (!existsSync(browserType.executablePath())) {
      return;
    }
    const stylesPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/styles.css');
    const css = readFileSync(stylesPath, 'utf8');
    const localesDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/i18n/locales');
    const locales = ['en', 'es', 'ja', 'ko', 'ru', 'zh-CN', 'zh-TW'].map((code) => ({
      code,
      json: JSON.parse(readFileSync(resolve(localesDir, `${code}.json`), 'utf8')) as { voice: Record<string, string> },
    }));
    const barsHtml = Array.from({ length: 28 }, () => '<span class="voice-hold-hud-bar" style="height: 16px; opacity: 0.8"></span>').join('');
    const longText = Array.from({ length: 40 }, (_, i) => `Line ${i + 1}: holding to dictate long technical text across multiple lines on iOS mobile viewport.`).join('\n');

    const zonesHtml = `
      <div class="voice-hold-zone voice-hold-zone-cancel" data-zone-target="cancel">
        <svg class="voice-hold-zone-arrow" width="14" height="14" viewBox="0 0 24 24"><path d="M19 12H5" /></svg>
        <span class="voice-hold-zone-label test-cancel-label">Cancel</span>
      </div>
      <div class="voice-hold-zone voice-hold-zone-send is-active" data-zone-target="send">
        <svg class="voice-hold-zone-arrow voice-hold-zone-send-icon" width="14" height="14" viewBox="0 0 24 24"><path d="M12 19V5" /></svg>
        <span class="voice-hold-zone-label test-send-label">Send</span>
      </div>
      <div class="voice-hold-zone voice-hold-zone-edit" data-zone-target="edit">
        <span class="voice-hold-zone-label test-edit-label">Edit</span>
        <svg class="voice-hold-zone-arrow" width="14" height="14" viewBox="0 0 24 24"><path d="M5 12h14" /></svg>
      </div>`;

    const browser = await browserType.launch({ headless: true });
    try {
      for (const reducedMotion of ['reduce', 'no-preference'] as const) {
        const context = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion });
        const page = await context.newPage();
        try {
          await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body>
            <div class="controls-composer controls-composer-voice-ready controls-composer-voice-pending controls-composer-voice-holding">
              <div class="controls-input controls-input-with-trailing-2" contenteditable="false"></div>
            </div>
            <div class="controls-composer controls-composer-voice-ready test-idle-ready">
              <div class="controls-input controls-input-with-trailing-1 test-idle-input" contenteditable="false"></div>
            </div>
            <div class="voice-overlay" style="display:none"></div>
            <button class="btn-voice btn-voice-active"></button>
            <div class="voice-hold-hud voice-hold-hud-zone-send" style="--voice-slide-x:0px;">
              <div class="voice-hold-hud-atmosphere">
                <div class="voice-hold-hud-aurora"></div>
                <div class="voice-hold-hud-aurora-core"></div>
              </div>
              <div class="voice-hold-hud-transcript-stage">
                <div class="voice-hold-hud-transcript">Hello<span class="voice-streaming-robot-cursor is-active"><svg><circle class="voice-robot-antenna"></circle></svg></span></div>
              </div>
              <div class="voice-hold-hud-card">
                <div class="voice-hold-hud-header">
                  <span class="voice-hold-hud-recognizing is-recognizing">
                    <span class="voice-status-dot voice-status-dot-active voice-status-dot-recognizing"></span>
                    <span class="voice-recognizing-dots"><i></i><i></i><i></i></span>
                    <span>Listening</span>
                  </span>
                </div>
                <div class="voice-hold-hud-active-hint is-send">Hint</div>
                <div class="voice-hold-hud-waveform">${barsHtml}</div>
                <div class="voice-hold-hud-zones">${zonesHtml}</div>
              </div>
            </div>
          </body></html>`);

          for (const zone of ['send', 'cancel', 'edit'] as const) {
            const computed = await page.evaluate(async ({ z, waitMs }) => {
              const hud = document.querySelector('.voice-hold-hud') as HTMLElement;
              hud.className = `voice-hold-hud voice-hold-hud-zone-${z}`;
              hud.style.setProperty('--voice-slide-x', z === 'cancel' ? '-52px' : z === 'edit' ? '52px' : '0px');
              const hint = document.querySelector('.voice-hold-hud-active-hint')!;
              hint.className = `voice-hold-hud-active-hint is-${z}`;
              for (const k of ['cancel', 'send', 'edit']) {
                document.querySelector(`.voice-hold-zone-${k}`)!.classList.toggle('is-active', k === z);
              }
              if (waitMs > 0) {
                const transcript = document.querySelector('.voice-hold-hud-transcript');
                await new Promise((resolve) => setTimeout(resolve, waitMs));
                if (transcript && typeof transcript.getAnimations === 'function') {
                  await Promise.race([
                    Promise.allSettled(transcript.getAnimations().map((a) => a.finished)),
                    new Promise((resolve) => setTimeout(resolve, 1_500)),
                  ]);
                }
              }
              const gs = (sel: string, pseudo?: string) => getComputedStyle(document.querySelector(sel)!, pseudo);
              return {
                composerReadyAfter: gs('.controls-composer-voice-ready', '::after').animationName,
                composerInput: gs('.controls-composer-voice-holding .controls-input').animationName,
                btnVoiceActive: gs('.btn-voice-active').animationName,
                hudAurora: gs('.voice-hold-hud-aurora').animationName,
                hudAuroraCore: gs('.voice-hold-hud-aurora-core').animationName,
                dotActive: gs('.voice-status-dot-active').animationName,
                recDot: gs('.voice-recognizing-dots i').animationName,
                robotCursor: gs('.voice-streaming-robot-cursor.is-active').animationName,
                robotAntenna: gs('.voice-robot-antenna').animationName,
                atmosphereTrans: gs('.voice-hold-hud-atmosphere').transitionProperty,
                hudTrans: gs('.voice-hold-hud').transitionProperty,
                auroraTrans: gs('.voice-hold-hud-aurora').transitionProperty,
                auroraCoreTrans: gs('.voice-hold-hud-aurora-core').transitionProperty,
                transcriptTrans: gs('.voice-hold-hud-transcript').transitionProperty,
                barTrans: gs('.voice-hold-hud-bar').transitionProperty,
                dotTrans: gs('.voice-status-dot').transitionProperty,
                hintTrans: gs('.voice-hold-hud-active-hint').transitionProperty,
                zoneTrans: gs('.voice-hold-zone').transitionProperty,
                atmosphereBlur: gs('.voice-hold-hud-atmosphere').backdropFilter,
                atmosphereMask: gs('.voice-hold-hud-atmosphere').maskImage || gs('.voice-hold-hud-atmosphere').webkitMaskImage,
                auroraFilter: gs('.voice-hold-hud-aurora').filter,
                cardBorderTopStyle: gs('.voice-hold-hud-card').borderTopStyle,
                cardBorderTopWidth: gs('.voice-hold-hud-card').borderTopWidth,
                transcriptBorderTopStyle: gs('.voice-hold-hud-transcript').borderTopStyle,
                transcriptBorderTopWidth: gs('.voice-hold-hud-transcript').borderTopWidth,
                transcriptBorderTopColor: gs('.voice-hold-hud-transcript').borderTopColor,
                transcriptBorderRadius: gs('.voice-hold-hud-transcript').borderRadius,
                transcriptBackgroundImage: gs('.voice-hold-hud-transcript').backgroundImage,
                transcriptBoxShadow: gs('.voice-hold-hud-transcript').boxShadow,
                transcriptBackdropFilter: gs('.voice-hold-hud-transcript').backdropFilter || gs('.voice-hold-hud-transcript').getPropertyValue('-webkit-backdrop-filter'),
                transcriptPointerEvents: gs('.voice-hold-hud-transcript').pointerEvents,
                hudPointerEvents: gs('.voice-hold-hud').pointerEvents,
                hintBorderTopStyle: gs('.voice-hold-hud-active-hint').borderTopStyle,
                zoneBorderTopStyle: gs(`.voice-hold-zone-${z}`).borderTopStyle,
                trailing2PaddingRight: gs('.controls-input-with-trailing-2').paddingRight,
                trailing1PaddingRight: gs('.test-idle-input').paddingRight,
                idleTouchAction: gs('.test-idle-input').touchAction,
                idleUserSelect: gs('.test-idle-input').getPropertyValue('-webkit-user-select'),
                overlayBorderRadius: gs('.voice-overlay').borderRadius,
                overlayZIndex: gs('.voice-overlay').zIndex,
              };
            }, { z: zone, waitMs: reducedMotion === 'no-preference' && zone !== 'send' ? 350 : 0 });

            expect(computed.trailing2PaddingRight).toBe('96px');
            expect(computed.trailing1PaddingRight).toBe('54px');
            expect(computed.idleTouchAction).toBe('manipulation');
            expect(computed.idleUserSelect).toBe('none');
            expect(computed.overlayBorderRadius).toBe('0px');
            expect(computed.overlayZIndex).toBe('2147483021');
            expect(computed.atmosphereBlur).toBe('none');
            expect(computed.atmosphereMask).toBe('none');
            expect(computed.auroraFilter).toBe('none');
            expect(computed.cardBorderTopStyle).toBe('none');
            expect(computed.cardBorderTopWidth).toBe('0px');
            expect(computed.transcriptBorderTopStyle).toBe('solid');
            expect(computed.transcriptBorderTopWidth).toBe('1px');
            expect(computed.transcriptBorderRadius).toBe('20px');
            expect(computed.transcriptBackgroundImage).toContain('linear-gradient');
            expect(computed.transcriptBoxShadow).not.toBe('none');
            expect(computed.transcriptBackdropFilter).toBe('none');
            expect(computed.transcriptPointerEvents).toBe('none');
            expect(computed.hudPointerEvents).toBe('none');
            if (zone === 'send') expect(computed.transcriptBorderTopColor).toContain('56, 189, 248');
            if (zone === 'cancel') expect(computed.transcriptBorderTopColor).toContain('248, 113, 113');
            if (zone === 'edit') expect(computed.transcriptBorderTopColor).toContain('52, 211, 153');
            expect(computed.hintBorderTopStyle).toBe('none');
            expect(computed.zoneBorderTopStyle).toBe('none');

            if (reducedMotion === 'reduce') {
              expect(computed.composerReadyAfter).toBe('none');
              expect(computed.composerInput).toBe('none');
              expect(computed.btnVoiceActive).toBe('none');
              expect(computed.hudAurora).toBe('none');
              expect(computed.hudAuroraCore).toBe('none');
              expect(computed.dotActive).toBe('none');
              expect(computed.recDot).toBe('none');
              expect(computed.robotCursor).toBe('none');
              expect(computed.robotAntenna).toBe('none');
              expect(computed.hudTrans).toBe('none');
              expect(computed.atmosphereTrans).toBe('none');
              expect(computed.auroraTrans).toBe('none');
              expect(computed.auroraCoreTrans).toBe('none');
              expect(computed.transcriptTrans).toBe('none');
              expect(computed.barTrans).toBe('none');
              expect(computed.dotTrans).toBe('none');
              expect(computed.hintTrans).toBe('none');
              expect(computed.zoneTrans).toBe('none');
            } else {
              expect(computed.composerReadyAfter).toBe('voice-editor-orbit');
              expect(computed.composerInput).toBe('voice-composer-energy-pulse');
              expect(computed.hudAurora).toBe('voice-aurora-drift');
              expect(computed.hudAuroraCore).toBe('voice-aurora-pulse');
              expect(computed.dotActive).toBe('voice-dot-pulse');
              expect(computed.recDot).toBe('voice-recognizing-bounce');
              expect(computed.robotCursor).toBe('voice-robot-bob');
              expect(computed.robotAntenna).toBe('voice-robot-antenna-pulse');
            }
          }
        } finally {
          await context.close();
        }
      }

      const viewports = [
        { width: 320, height: 568, sat: 0, sab: 0 },
        { width: 390, height: 500, sat: 0, sab: 0 },
        { width: 390, height: 844, sat: 47, sab: 34 },
        { width: 430, height: 932, sat: 59, sab: 34 },
      ];
      for (const vp of viewports) {
        const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, hasTouch: true });
        const page = await context.newPage();
        try {
          await page.setContent(`<!doctype html><html style="--sat:${vp.sat}px;--sab:${vp.sab}px;"><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body>
            <div class="subcard" style="isolation:isolate;position:relative;z-index:1;height:100vh;">
              <div class="controls-wrapper" style="position:fixed;bottom:0;left:0;right:0;z-index:13;">
                <span class="session-live-status-inline working" style="position:fixed;left:0;right:0;bottom:140px;height:44px;z-index:999999;">Running command</span>
              </div>
            </div>
            <div class="voice-hold-hud voice-hold-hud-zone-send">
              <div class="voice-hold-hud-atmosphere">
                <div class="voice-hold-hud-aurora"></div>
                <div class="voice-hold-hud-aurora-core"></div>
              </div>
              <div class="voice-hold-hud-transcript-stage">
                <div class="voice-hold-hud-transcript"></div>
              </div>
              <div class="voice-hold-hud-card">
                <div class="voice-hold-hud-header">
                  <span class="voice-hold-hud-recognizing is-recognizing">
                    <span class="voice-status-dot voice-status-dot-active voice-status-dot-recognizing"></span>
                    <span class="voice-recognizing-dots"><i></i><i></i><i></i></span>
                    <span class="test-rec-label"></span>
                  </span>
                </div>
                <div class="voice-hold-hud-active-hint is-send"></div>
                <div class="voice-hold-hud-waveform">${barsHtml}</div>
                <div class="voice-hold-hud-zones">${zonesHtml}</div>
              </div>
            </div>
          </body></html>`);

          for (const { code, json } of locales) {
            const v = json.voice;
            for (const zone of ['send', 'cancel', 'edit'] as const) {
              const activeHint = zone === 'cancel' ? v.release_to_cancel : zone === 'edit' ? v.release_to_edit : v.release_to_send;
              for (const [mode, textVal] of [['short', 'Hello'], ['long', longText]] as const) {
                const m = await page.evaluate(({ zone: z, recLabel, textVal: tv, activeHint: ah, cancelLabel, sendLabel, editLabel }) => {
                  const hudEl = document.querySelector('.voice-hold-hud')!;
                  hudEl.className = `voice-hold-hud voice-hold-hud-zone-${z}`;
                  document.querySelector('.test-rec-label')!.textContent = recLabel;
                  const trEl = document.querySelector('.voice-hold-hud-transcript')!;
                  trEl.textContent = tv;
                  const hintEl = document.querySelector('.voice-hold-hud-active-hint')!;
                  hintEl.className = `voice-hold-hud-active-hint is-${z}`;
                  hintEl.textContent = ah;
                  document.querySelector('.test-cancel-label')!.textContent = cancelLabel;
                  document.querySelector('.test-send-label')!.textContent = sendLabel;
                  document.querySelector('.test-edit-label')!.textContent = editLabel;
                  for (const k of ['cancel', 'send', 'edit']) {
                    document.querySelector(`.voice-hold-zone-${k}`)!.classList.toggle('is-active', k === z);
                  }
                  const r = (sel: string) => document.querySelector(sel)!.getBoundingClientRect();
                  const card = r('.voice-hold-hud-card');
                  const atmosphere = r('.voice-hold-hud-atmosphere');
                  const header = r('.voice-hold-hud-header');
                  const transcript = r('.voice-hold-hud-transcript');
                  const hint = r('.voice-hold-hud-active-hint');
                  const zones = r('.voice-hold-hud-zones');
                  const cancelCue = r('[data-zone-target="cancel"]');
                  const sendCue = r('[data-zone-target="send"]');
                  const editCue = r('[data-zone-target="edit"]');
                  const cancelCenterX = cancelCue.left + cancelCue.width / 2;
                  const sendCenterX = sendCue.left + sendCue.width / 2;
                  const editCenterX = editCue.left + editCue.width / 2;
                  const strip = r('.session-live-status-inline');
                  const stripMidX = strip.left + strip.width / 2;
                  const stripMidY = strip.top + strip.height / 2;
                  const prevPe = (hudEl as HTMLElement).style.pointerEvents;
                  (hudEl as HTMLElement).style.pointerEvents = 'auto';
                  const topAtStrip = document.elementFromPoint(stripMidX, stripMidY);
                  (hudEl as HTMLElement).style.pointerEvents = prevPe;
                  return {
                    hudZ: getComputedStyle(hudEl).zIndex,
                    atmosphereBottom: Math.round(atmosphere.bottom),
                    cardTop: Math.round(card.top),
                    cardBottom: Math.round(card.bottom),
                    cardLeft: Math.round(card.left),
                    cardRight: Math.round(card.right),
                    headerTop: Math.round(header.top),
                    zonesBottom: Math.round(zones.bottom),
                    cancelCenterX,
                    sendCenterX,
                    editCenterX,
                    cancelLeft: cancelCue.left,
                    editRight: editCue.right,
                    hintBottom: Math.round(hint.bottom),
                    transcriptTop: Math.round(transcript.top),
                    transcriptBottom: Math.round(transcript.bottom),
                    transcriptCenterX: Math.round(transcript.left + transcript.width / 2),
                    transcriptCenterY: Math.round(transcript.top + transcript.height / 2),
                    transcriptH: Math.round(transcript.height),
                    transcriptScrollH: trEl.scrollHeight,
                    transcriptClientH: trEl.clientHeight,
                    scrollOverflow: document.documentElement.scrollWidth > window.innerWidth,
                    hudCoversStrip: card.top <= stripMidY && card.bottom >= stripMidY ? Boolean(topAtStrip?.closest('.voice-hold-hud')) : true,
                  };
                }, {
                  zone,
                  recLabel: v.recognizing,
                  textVal,
                  activeHint,
                  cancelLabel: v.slide_left_cancel,
                  sendLabel: v.release_to_send,
                  editLabel: v.slide_right_edit,
                });

                expect(m.hudZ, `${code}/${zone}/${mode} z-index`).toBe('2147483022');
                expect(m.hudCoversStrip, `${code}/${zone}/${mode} covered by live strip`).toBe(true);
                expect(m.atmosphereBottom, `${code}/${zone}/${mode} atmosphereBottom`).toBe(vp.height);
                expect(m.cardTop, `${code}/${zone}/${mode} cardTop`).toBeGreaterThanOrEqual(11 + vp.sat);
                expect(m.cardBottom, `${code}/${zone}/${mode} cardBottom`).toBeLessThanOrEqual(vp.height);
                expect(m.headerTop, `${code}/${zone}/${mode} headerTop`).toBeGreaterThanOrEqual(m.cardTop);
                expect(m.zonesBottom, `${code}/${zone}/${mode} zonesBottom`).toBeLessThanOrEqual(vp.height - 20 - vp.sab);
                expect(m.hintBottom, `${code}/${zone}/${mode} hintBottom`).toBeLessThanOrEqual(m.cardBottom);
                expect(m.transcriptTop, `${code}/${zone}/${mode} transcriptTop`).toBeGreaterThanOrEqual(12 + vp.sat);
                expect(m.transcriptBottom, `${code}/${zone}/${mode} transcriptBottom vs cardTop`).toBeLessThanOrEqual(m.cardTop);
                expect(Math.abs(m.transcriptCenterX - vp.width / 2), `${code}/${zone}/${mode} transcriptCenterX`).toBeLessThanOrEqual(2);
                if (vp.height >= 800) {
                  expect(m.transcriptCenterY, `${code}/${zone}/${mode} transcriptCenterY`).toBeGreaterThanOrEqual(vp.height * 0.38);
                  expect(m.transcriptCenterY, `${code}/${zone}/${mode} transcriptCenterY`).toBeLessThanOrEqual(vp.height * 0.56);
                } else {
                  expect(m.transcriptCenterY, `${code}/${zone}/${mode} short-screen transcriptCenterY`).toBeLessThan(m.cardTop);
                }
                expect(m.scrollOverflow, `${code}/${zone}/${mode} overflow`).toBe(false);
                expect(m.cancelCenterX).toBeLessThan(m.sendCenterX);
                expect(m.sendCenterX).toBeLessThan(m.editCenterX);
                expect(m.cancelLeft).toBeGreaterThanOrEqual(m.cardLeft);
                expect(m.editRight).toBeLessThanOrEqual(m.cardRight);
                if (mode === 'long') {
                  expect(m.transcriptScrollH, `${code}/${zone}/long scrollable`).toBeGreaterThan(m.transcriptClientH);
                } else {
                  expect(m.transcriptH, `${code}/${zone}/short transcriptH`).toBeGreaterThanOrEqual(32);
                }
              }
            }
          }
        } finally {
          await context.close();
        }
      }

      // Compressed --vvh portrait/landscape counterexamples: physical viewport height unchanged, only --vvh shrinks
      const compressedCases = [
        { width: 390, height: 844, sat: 47, sab: 34, vvh: 250 },
        { width: 844, height: 390, sat: 0, sab: 21, vvh: 200 },
        { width: 844, height: 390, sat: 0, sab: 21, vvh: undefined },
      ];
      for (const vc of compressedCases) {
        const effectiveH = vc.vvh ?? vc.height;
        const context = await browser.newContext({ viewport: { width: vc.width, height: vc.height }, hasTouch: true });
        const page = await context.newPage();
        try {
          const vvhStyle = vc.vvh !== undefined ? `--vvh:${vc.vvh}px;` : '';
          await page.setContent(`<!doctype html><html style="--sat:${vc.sat}px;--sab:${vc.sab}px;${vvhStyle}"><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body>
            <div class="voice-hold-hud voice-hold-hud-zone-send">
              <div class="voice-hold-hud-atmosphere">
                <div class="voice-hold-hud-aurora"></div>
                <div class="voice-hold-hud-aurora-core"></div>
              </div>
              <div class="voice-hold-hud-transcript-stage">
                <div class="voice-hold-hud-transcript"></div>
              </div>
              <div class="voice-hold-hud-card">
                <div class="voice-hold-hud-header">
                  <span class="voice-hold-hud-recognizing is-recognizing">
                    <span class="voice-status-dot voice-status-dot-active voice-status-dot-recognizing"></span>
                    <span class="voice-recognizing-dots"><i></i><i></i><i></i></span>
                    <span class="test-rec-label"></span>
                  </span>
                </div>
                <div class="voice-hold-hud-active-hint is-send"></div>
                <div class="voice-hold-hud-waveform">${barsHtml}</div>
                <div class="voice-hold-hud-zones">${zonesHtml}</div>
              </div>
            </div>
          </body></html>`);

          for (const { code, json } of locales) {
            const v = json.voice;
            for (const zone of ['send', 'cancel', 'edit'] as const) {
              const activeHint = zone === 'cancel' ? v.release_to_cancel : zone === 'edit' ? v.release_to_edit : v.release_to_send;
              for (const [mode, textVal] of [['short', 'Hello'], ['long', longText]] as const) {
                const m = await page.evaluate(({ zone: z, recLabel, textVal: tv, activeHint: ah, cancelLabel, sendLabel, editLabel }) => {
                  const hudEl = document.querySelector('.voice-hold-hud') as HTMLElement;
                  hudEl.className = `voice-hold-hud voice-hold-hud-zone-${z}`;
                  document.querySelector('.test-rec-label')!.textContent = recLabel;
                  const trEl = document.querySelector('.voice-hold-hud-transcript') as HTMLElement;
                  trEl.textContent = tv;
                  const hintEl = document.querySelector('.voice-hold-hud-active-hint')!;
                  hintEl.className = `voice-hold-hud-active-hint is-${z}`;
                  hintEl.textContent = ah;
                  document.querySelector('.test-cancel-label')!.textContent = cancelLabel;
                  document.querySelector('.test-send-label')!.textContent = sendLabel;
                  document.querySelector('.test-edit-label')!.textContent = editLabel;
                  for (const k of ['cancel', 'send', 'edit']) {
                    document.querySelector(`.voice-hold-zone-${k}`)!.classList.toggle('is-active', k === z);
                  }
                  const cardEl = document.querySelector('.voice-hold-hud-card') as HTMLElement;
                  const stageEl = document.querySelector('.voice-hold-hud-transcript-stage') as HTMLElement;
                  const r = (el: Element) => el.getBoundingClientRect();
                  const hud = r(hudEl);
                  const stage = r(stageEl);
                  const transcript = r(trEl);
                  const card = r(cardEl);
                  const zones = r(document.querySelector('.voice-hold-hud-zones')!);
                  return {
                    hudBottom: Math.round(hud.bottom),
                    stageTop: Math.round(stage.top),
                    transcriptTop: Math.round(transcript.top),
                    transcriptBottom: Math.round(transcript.bottom),
                    transcriptCenterX: Math.round(transcript.left + transcript.width / 2),
                    cardTop: Math.round(card.top),
                    cardBottom: Math.round(card.bottom),
                    cardScrollH: cardEl.scrollHeight,
                    cardClientH: cardEl.clientHeight,
                    zonesBottom: Math.round(zones.bottom),
                    transcriptScrollH: trEl.scrollHeight,
                    transcriptClientH: trEl.clientHeight,
                    scrollOverflow: document.documentElement.scrollWidth > window.innerWidth,
                    hudPointerEvents: getComputedStyle(hudEl).pointerEvents,
                    transcriptPointerEvents: getComputedStyle(trEl).pointerEvents,
                  };
                }, {
                  zone,
                  recLabel: v.recognizing,
                  textVal,
                  activeHint,
                  cancelLabel: v.slide_left_cancel,
                  sendLabel: v.release_to_send,
                  editLabel: v.slide_right_edit,
                });

                const label = `${vc.width}x${vc.height}/vvh=${vc.vvh ?? 'none'}/${code}/${zone}/${mode}`;
                expect(m.hudBottom, `${label} hudBottom`).toBe(effectiveH);
                expect(m.stageTop, `${label} stageTop`).toBeGreaterThanOrEqual(12 + vc.sat);
                expect(m.transcriptTop, `${label} transcriptTop`).toBeGreaterThanOrEqual(12 + vc.sat);
                expect(m.transcriptBottom, `${label} transcriptBottom <= cardTop`).toBeLessThanOrEqual(m.cardTop);
                expect(m.cardBottom, `${label} cardBottom`).toBeLessThanOrEqual(effectiveH);
                expect(m.cardScrollH, `${label} card not clipped`).toBeLessThanOrEqual(m.cardClientH + 1);
                expect(m.zonesBottom, `${label} zonesBottom`).toBeLessThanOrEqual(effectiveH - vc.sab);
                expect(Math.abs(m.transcriptCenterX - vc.width / 2), `${label} centerX`).toBeLessThanOrEqual(2);
                expect(m.scrollOverflow, `${label} overflow`).toBe(false);
                expect(m.hudPointerEvents).toBe('none');
                expect(m.transcriptPointerEvents).toBe('none');
                if (mode === 'long') {
                  expect(m.transcriptScrollH, `${label} scrollable`).toBeGreaterThan(m.transcriptClientH);
                }
              }
            }
          }
        } finally {
          await context.close();
        }
      }
    } finally {
      await browser.close();
    }
  });

  it('enforces read-only CSS editing across ready/pending/holding/disabled voice states and restores plaintext editing on short tap and desktop in chromium', { timeout: 60_000 }, async () => {
    vi.useRealTimers();
    const require = createRequire(import.meta.url);
    const browserType = (require('playwright') as typeof import('playwright')).chromium;
    if (!existsSync(browserType.executablePath())) {
      return;
    }
    const stylesCss = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../src/styles.css'), 'utf8');
    expect(stylesCss).toContain('-webkit-touch-callout: none');
    const browser = await browserType.launch({ headless: true });
    try {
      const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const page = await mobileContext.newPage();

      // Non-editable mobile states MUST enforce -webkit-user-modify: read-only and reject keyboard mutation
      const lockedCases = [
        { name: 'ready-unfocused', composerClass: 'controls-composer controls-composer-voice-ready', inputClass: 'controls-input', ce: 'false' },
        { name: 'pending-unfocused', composerClass: 'controls-composer controls-composer-voice-ready controls-composer-voice-pending', inputClass: 'controls-input', ce: 'false' },
        { name: 'holding', composerClass: 'controls-composer controls-composer-voice-ready controls-composer-voice-holding', inputClass: 'controls-input', ce: 'false' },
        { name: 'disabled', composerClass: 'controls-composer', inputClass: 'controls-input controls-input-disabled', ce: 'false' },
      ];

      for (const tc of lockedCases) {
        await page.setContent(
          `<!doctype html><html><head><style>${stylesCss}</style></head><body>` +
          `<div class="${tc.composerClass}"><div class="${tc.inputClass}" contenteditable="${tc.ce}">hello</div></div>` +
          `</body></html>`,
        );
        await page.$eval('.controls-input', (el) => (el as HTMLElement).focus());
        await page.keyboard.type('X');
        const result = await page.$eval('.controls-input', (el) => {
          const cs = getComputedStyle(el);
          return {
            modify: cs.getPropertyValue('-webkit-user-modify'),
            select: cs.getPropertyValue('-webkit-user-select'),
            touchAction: cs.getPropertyValue('touch-action'),
            text: el.textContent,
          };
        });
        expect(result.modify, `${tc.name} -webkit-user-modify`).toBe('read-only');
        expect(result.select, `${tc.name} -webkit-user-select`).toBe('none');
        expect(result.text, `${tc.name} rejects typing`).toBe('hello');
        if (tc.name === 'holding') {
          expect(result.touchAction, `${tc.name} touch-action`).toBe('none');
        } else if (tc.name !== 'disabled') {
          expect(result.touchAction, `${tc.name} touch-action`).toBe('manipulation');
        }
      }

      // Short-tap focused mobile state MUST restore read-write-plaintext-only and accept typing
      await page.setContent(
        `<!doctype html><html><head><style>${stylesCss}</style></head><body>` +
        `<div class="controls-composer controls-composer-voice-ready"><div class="controls-input" contenteditable="true">hello</div></div>` +
        `</body></html>`,
      );
      await page.$eval('.controls-input', (el) => (el as HTMLElement).focus());
      await page.keyboard.type('X');
      const mobileFocused = await page.$eval('.controls-input', (el) => {
        const cs = getComputedStyle(el);
        return {
          modify: cs.getPropertyValue('-webkit-user-modify'),
          select: cs.getPropertyValue('-webkit-user-select'),
          text: el.textContent,
        };
      });
      expect(mobileFocused.modify).toBe('read-write-plaintext-only');
      expect(mobileFocused.select).toBe('text');
      expect(mobileFocused.text).toBe('Xhello');
      await mobileContext.close();

      // Desktop layout MUST keep read-write-plaintext-only editing intact
      const desktopContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const desktopPage = await desktopContext.newPage();
      await desktopPage.setContent(
        `<!doctype html><html><head><style>${stylesCss}</style></head><body>` +
        `<div class="controls-composer"><div class="controls-input" contenteditable="true">hello</div></div>` +
        `</body></html>`,
      );
      await desktopPage.$eval('.controls-input', (el) => (el as HTMLElement).focus());
      await desktopPage.keyboard.type('D');
      const desktopState = await desktopPage.$eval('.controls-input', (el) => {
        const cs = getComputedStyle(el);
        return {
          modify: cs.getPropertyValue('-webkit-user-modify'),
          select: cs.getPropertyValue('-webkit-user-select'),
          text: el.textContent,
        };
      });
      expect(desktopState.modify).toBe('read-write-plaintext-only');
      expect(desktopState.select).toBe('text');
      expect(desktopState.text).toBe('Dhello');
      await desktopContext.close();
    } finally {
      await browser.close();
    }
  });

  it('exercises real interactive SessionControls touch/pointer tap-guard, slide-hold, failed-hold keyboard fallback, and active cancel in mobile Chromium', { timeout: 60000 }, async () => {
    vi.useRealTimers();
    const require = createRequire(import.meta.url);
    const browserType = (require('playwright') as typeof import('playwright')).chromium;
    if (!existsSync(browserType.executablePath())) {
      return;
    }
    const testDir = dirname(fileURLToPath(import.meta.url));
    const webDir = resolve(testDir, '../..');
    const stylesCss = readFileSync(resolve(webDir, 'src/styles.css'), 'utf8');

    const entrySource = `
      import { h, render } from 'preact';
      (globalThis as any).preactH = h;
      import { SessionControls } from './src/components/SessionControls.tsx';
      const ws = { connected: true, send: () => {}, sendSessionCommand: (cmd, payload) => { (window.__sentCommands = window.__sentCommands || []).push({ cmd, payload }); }, onMessage: () => () => {} };
      const session = { name: 'deck_main', project: 'main', role: 'main', agentType: 'claude-code-sdk', state: 'idle', runtimeType: 'transport', projectDir: '/tmp/project' };
      const quickData = { data: { history: [], sessionHistory: {}, commands: [], phrases: [] }, loaded: true, recordHistory: () => {}, addCommand: () => {}, addPhrase: () => {}, removeCommand: () => {}, removePhrase: () => {}, removeHistory: () => {}, removeSessionHistory: () => {}, clearHistory: () => {}, clearSessionHistory: () => {} };
      render(<SessionControls ws={ws} activeSession={session} quickData={quickData} sessions={[]} subSessions={[]} serverId="srv-1" />, document.getElementById('app'));
    `;

    // Bundle in a clean Node subprocess to avoid jsdom cross-realm TextEncoder/Uint8Array mismatch in esbuild
    const bundleCode = execFileSync(
      process.execPath,
      [
        '-e',
        `
        const esbuild = require(require('path').resolve(process.cwd(), 'node_modules/esbuild'));
        const entry = process.env.BUILD_ENTRY;
        const stubPlugin = {
          name: 'chromium-session-controls-stubs',
          setup(build) {
            build.onResolve({ filter: /^\\.\\/VoiceInput\\.js$/ }, (args) =>
              args.importer.endsWith('SessionControls.tsx') ? { path: 'voice-input-stub', namespace: 'stub' } : null,
            );
            build.onResolve({ filter: /^\\.\\/VoiceOverlay\\.js$/ }, (args) =>
              args.importer.endsWith('SessionControls.tsx') ? { path: 'voice-overlay-stub', namespace: 'stub' } : null,
            );
            build.onResolve({ filter: /^react-i18next$/ }, () => ({ path: 'i18n-stub', namespace: 'stub' }));
            build.onResolve({ filter: /^node:module$/ }, () => ({ path: 'node-module-stub', namespace: 'stub' }));
            build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
              if (args.path === 'node-module-stub') {
                return { contents: 'export const createRequire = () => () => ({});', loader: 'js' };
              }
              if (args.path === 'voice-input-stub') {
                return {
                  contents: 'export const isAvailable=()=>true;export const prewarm=(o)=>window.__voiceMock.prewarm(o);export const primeVoiceGesture=(o)=>window.__voiceMock.primeVoiceGesture?.(o)??window.__voiceMock.primeWebGesture?.(o)??false;export const cancelVoiceGesturePrime=()=>(window.__voiceMock.cancelVoiceGesturePrime??window.__voiceMock.cancelWebGesturePrime)?.();export const triggerHapticFeedback=(m,s)=>window.__voiceMock.triggerHapticFeedback?.(m,s)??Promise.resolve();export const primeWebGesture=(o)=>window.__voiceMock.primeWebGesture?.(o)??false;export const cancelWebGesturePrime=()=>window.__voiceMock.cancelWebGesturePrime?.();export const startListening=(...a)=>window.__voiceMock.startListening(...a);export const stopListening=(o)=>window.__voiceMock.stopListening(o);export const onAudioLevel=(cb)=>window.__voiceMock.onAudioLevel(cb);',
                  loader: 'js',
                };
              }
              if (args.path === 'voice-overlay-stub') {
                return { contents: 'export const VoiceOverlay = (p) => p.open ? globalThis.preactH?.("div", { class: "mock-voice-overlay", "data-initial-text": p.initialText ?? "" }) : null;', loader: 'js' };
              }
              return { contents: 'export const useTranslation = () => ({ t: (k) => k, i18n: { language: "en" } });', loader: 'js' };
            });
          },
        };
        esbuild.build({
          stdin: { contents: entry, resolveDir: process.cwd(), loader: 'tsx' },
          absWorkingDir: process.cwd(),
          bundle: true,
          format: 'iife',
          write: false,
          jsx: 'automatic',
          jsxImportSource: 'preact',
          tsconfig: require('path').resolve(process.cwd(), 'tsconfig.json'),
          plugins: [stubPlugin],
        }).then((built) => {
          process.stdout.write(built.outputFiles[0].text);
        }).catch((err) => {
          console.error(err);
          process.exit(1);
        });
        `,
      ],
      {
        cwd: webDir,
        env: { ...process.env, BUILD_ENTRY: entrySource },
        encoding: 'utf8',
        maxBuffer: 20 * 1024 * 1024,
      },
    );

    const browser = await browserType.launch({ headless: true });
    try {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
      const page = await context.newPage();
      await page.route('https://imcodes.test/**', async (route) => {
        const url = route.request().url();
        if (url === 'https://imcodes.test/') {
          await route.fulfill({
            status: 200,
            contentType: 'text/html; charset=utf-8',
            body: `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${stylesCss}</style></head><body><div id="app"></div></body></html>`,
          });
          return;
        }
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      });

      await page.addInitScript(() => {
        const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
        let vvHeight = 844;
        const fakeVv = {
          get height() { return vvHeight; },
          get width() { return window.innerWidth; },
          offsetTop: 0,
          offsetLeft: 0,
          pageTop: 0,
          pageLeft: 0,
          scale: 1,
          addEventListener: (type: string, fn: EventListenerOrEventListenerObject) => {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type)!.add(fn);
          },
          removeEventListener: (type: string, fn: EventListenerOrEventListenerObject) => {
            listeners.get(type)?.delete(fn);
          },
        };
        Object.defineProperty(window, 'visualViewport', {
          configurable: true,
          get: () => fakeVv,
        });
        (window as any).__setFakeVvHeight = (h: number) => {
          vvHeight = h;
          const ev = new Event('resize');
          listeners.get('resize')?.forEach((fn) => {
            if (typeof fn === 'function') fn(ev);
            else fn.handleEvent(ev);
          });
        };
      });

      await page.goto('https://imcodes.test/');
      await page.evaluate(() => {
        (window as any).__sentCommands = [];
        (window as any).__voiceCalls = {
          start: 0,
          stop: 0,
          prime: 0,
          cancelPrime: 0,
          haptic: 0,
          nextStartResult: true,
          nextBufferedText: '',
        };
        (window as any).__voiceMock = {
          prewarm: async () => {},
          primeVoiceGesture: () => {
            (window as any).__voiceCalls.prime += 1;
            return true;
          },
          cancelVoiceGesturePrime: () => {
            (window as any).__voiceCalls.cancelPrime += 1;
          },
          triggerHapticFeedback: async () => {
            (window as any).__voiceCalls.haptic += 1;
          },
          primeWebGesture: () => {
            (window as any).__voiceCalls.prime += 1;
            return true;
          },
          cancelWebGesturePrime: () => {
            (window as any).__voiceCalls.cancelPrime += 1;
          },
          startListening: async (onResult: (text: string, isFinal: boolean) => void, onListeningChange?: (listening: boolean) => void) => {
            (window as any).__voiceCalls.start += 1;
            const ok = !!(window as any).__voiceCalls.nextStartResult;
            if (ok) {
              onListeningChange?.(true);
              const buffered = (window as any).__voiceCalls.nextBufferedText;
              if (buffered) onResult?.(buffered, false);
            }
            return ok;
          },
          stopListening: async () => {
            (window as any).__voiceCalls.stop += 1;
          },
          onAudioLevel: () => () => {},
        };
      });
      await page.addScriptTag({ content: bundleCode });
      await page.waitForSelector('.controls-composer-voice-ready .controls-input');

      // 1. Real mobile tap (60ms with dx=12 thumb drift) must focus composer for real Chromium typing and never start voice
      const box = await page.locator('.controls-input').boundingBox();
      expect(box).not.toBeNull();
      const cx = box!.x + box!.width / 2;
      const cy = box!.y + box!.height / 2;

      await page.evaluate(async ({ x, y }) => {
        const el = document.querySelector('.controls-input')!;
        el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 1, pointerType: 'touch', isPrimary: true, button: 0, buttons: 1 }));
        await new Promise((r) => setTimeout(r, 60));
        el.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, clientX: x + 12, clientY: y + 1, pointerId: 1, pointerType: 'touch', isPrimary: true, button: 0, buttons: 1 }));
        el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, clientX: x + 12, clientY: y + 1, pointerId: 1, pointerType: 'touch', isPrimary: true, button: 0, buttons: 0 }));
      }, { x: cx, y: cy });

      await page.keyboard.type('abc');
      const tapResult = await page.evaluate(() => {
        const el = document.querySelector('.controls-input') as HTMLElement;
        return {
          starts: (window as any).__voiceCalls.start,
          ce: el.getAttribute('contenteditable'),
          focused: document.activeElement === el,
          text: el.textContent,
        };
      });
      expect(tapResult.starts).toBe(0);
      expect(tapResult.ce).toBe('true');
      expect(tapResult.focused).toBe(true);
      expect(tapResult.text).toBe('abc');

      // Clear & reset to unfocused
      await page.evaluate(() => {
        const el = document.querySelector('.controls-input') as HTMLElement;
        el.textContent = '';
        el.blur();
      });

      // 2. Slide-hold (>=180ms move, >=280ms promote, >=24px) whose startListening resolves false MUST still focus composer so real typing succeeds
      await page.evaluate(async ({ x, y }) => {
        (window as any).__voiceCalls.nextStartResult = false;
        const el = document.querySelector('.controls-input')!;
        el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 2, pointerType: 'touch', isPrimary: true, button: 0, buttons: 1 }));
        await new Promise((r) => setTimeout(r, 190));
        el.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, clientX: x + 26, clientY: y + 1, pointerId: 2, pointerType: 'touch', isPrimary: true, button: 0, buttons: 1 }));
        await new Promise((r) => setTimeout(r, 110));
        el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, clientX: x + 26, clientY: y + 1, pointerId: 2, pointerType: 'touch', isPrimary: true, button: 0, buttons: 0 }));
      }, { x: cx, y: cy });

      await page.keyboard.type('ok');
      const failedHoldResult = await page.evaluate(() => {
        const el = document.querySelector('.controls-input') as HTMLElement;
        return {
          starts: (window as any).__voiceCalls.start,
          ce: el.getAttribute('contenteditable'),
          focused: document.activeElement === el,
          text: el.textContent,
          hudPresent: !!document.querySelector('.voice-hold-hud'),
        };
      });
      expect(failedHoldResult.starts).toBe(1);
      expect(failedHoldResult.ce).toBe('true');
      expect(failedHoldResult.focused).toBe(true);
      expect(failedHoldResult.text).toBe('ok');
      expect(failedHoldResult.hudPresent).toBe(false);

      // Reset to unfocused
      await page.evaluate(() => {
        const el = document.querySelector('.controls-input') as HTMLElement;
        el.textContent = '';
        el.blur();
      });

      // 3. Active hold (startListening -> true) + slide left into cancel & release stays unfocused and clears HUD
      await page.evaluate(async ({ x, y }) => {
        (window as any).__voiceCalls.nextStartResult = true;
        const el = document.querySelector('.controls-input')!;
        el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 3, pointerType: 'touch', isPrimary: true, button: 0, buttons: 1 }));
        await new Promise((r) => setTimeout(r, 190));
        el.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, clientX: x + 26, clientY: y, pointerId: 3, pointerType: 'touch', isPrimary: true, button: 0, buttons: 1 }));
        await new Promise((r) => setTimeout(r, 110));
        el.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, clientX: x - 110, clientY: y, pointerId: 3, pointerType: 'touch', isPrimary: true, button: 0, buttons: 1 }));
        el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, clientX: x - 110, clientY: y, pointerId: 3, pointerType: 'touch', isPrimary: true, button: 0, buttons: 0 }));
        await new Promise((r) => setTimeout(r, 20));
      }, { x: cx, y: cy });

      const activeCancelResult = await page.evaluate(() => {
        const el = document.querySelector('.controls-input') as HTMLElement;
        return {
          starts: (window as any).__voiceCalls.start,
          stops: (window as any).__voiceCalls.stop,
          ce: el.getAttribute('contenteditable'),
          focused: document.activeElement === el,
          hudPresent: !!document.querySelector('.voice-hold-hud'),
        };
      });
      expect(activeCancelResult.starts).toBe(2);
      expect(activeCancelResult.stops).toBe(2); // 1 defensive stop from step 2 failed hold + 1 from step 3 active cancel
      expect(activeCancelResult.ce).toBe('false');
      expect(activeCancelResult.focused).toBe(false);
      expect(activeCancelResult.hudPresent).toBe(false);

      // 4. Chromium check: soft keyboard open -> dismiss without blur restores contenteditable=false & hold-to-talk (plus lostpointercapture & embedded mic dedup)
      const dismissResult = await page.evaluate(async ({ x, y }) => {
        const el = document.querySelector('.controls-input') as HTMLElement;
        el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 4, pointerType: 'touch', isPrimary: true, button: 0, buttons: 1 }));
        await new Promise((r) => setTimeout(r, 30));
        el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 4, pointerType: 'touch', isPrimary: true, button: 0, buttons: 0 }));
        await new Promise((r) => setTimeout(r, 20));
        const focusedAfterTap = document.activeElement === el;
        const ceAfterTap = el.getAttribute('contenteditable');

        // Soft keyboard opens (844 -> 500): must keep composer focused & editable
        (window as any).__setFakeVvHeight(500);
        await new Promise((r) => setTimeout(r, 20));
        const focusedWhileKbOpen = document.activeElement === el;
        const ceWhileKbOpen = el.getAttribute('contenteditable');

        // Soft keyboard dismisses via viewport restore WITHOUT firing blur: must blur & restore contenteditable=false
        (window as any).__setFakeVvHeight(844);
        await new Promise((r) => setTimeout(r, 20));
        const focusedAfterDismiss = document.activeElement === el;
        const ceAfterDismiss = el.getAttribute('contenteditable');

        // Hold-to-talk recovers immediately (and survives lostpointercapture(buttons=0) before pointerup)
        const startsBeforeHold = (window as any).__voiceCalls.start;
        const stopsBeforeHold = (window as any).__voiceCalls.stop;
        (window as any).__voiceCalls.nextStartResult = true;
        el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 5, pointerType: 'touch', isPrimary: true, button: 0, buttons: 1 }));
        await new Promise((r) => setTimeout(r, 195));
        el.dispatchEvent(new PointerEvent('lostpointercapture', { bubbles: true, pointerId: 5, pointerType: 'touch', buttons: 0 }));
        await new Promise((r) => setTimeout(r, 180));
        const hudWhileHolding = !!document.querySelector('.voice-hold-hud');
        const startsDuringHold = (window as any).__voiceCalls.start - startsBeforeHold;
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 5, pointerType: 'touch', isPrimary: true, button: 0, buttons: 0 }));
        await new Promise((r) => setTimeout(r, 20));
        const stopsAfterRelease = (window as any).__voiceCalls.stop - stopsBeforeHold;

        // Embedded mic button pointerdown + trailing click deduplicates to 1 prime
        const micBtn = document.querySelector('.btn-voice-embedded') as HTMLButtonElement | null;
        const primesBeforeMic = (window as any).__voiceCalls.prime;
        if (micBtn) {
          const micRect = micBtn.getBoundingClientRect();
          const mx = micRect.left + micRect.width / 2;
          const my = micRect.top + micRect.height / 2;
          micBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: mx, clientY: my, pointerId: 6, pointerType: 'touch', isPrimary: true, button: 0, buttons: 1 }));
          micBtn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, clientX: mx, clientY: my, pointerId: 6, pointerType: 'touch', isPrimary: true, button: 0, buttons: 0 }));
          micBtn.click();
          await new Promise((r) => setTimeout(r, 20));
        }
        const primesAfterMic = (window as any).__voiceCalls.prime - primesBeforeMic;

        return {
          focusedAfterTap,
          ceAfterTap,
          focusedWhileKbOpen,
          ceWhileKbOpen,
          focusedAfterDismiss,
          ceAfterDismiss,
          hudWhileHolding,
          startsDuringHold,
          stopsAfterRelease,
          hasMicBtn: !!micBtn,
          primesAfterMic,
        };
      }, { x: cx, y: cy });
      expect(dismissResult.focusedAfterTap).toBe(true);
      expect(dismissResult.ceAfterTap).toBe('true');
      expect(dismissResult.focusedWhileKbOpen).toBe(true);
      expect(dismissResult.ceWhileKbOpen).toBe('true');
      expect(dismissResult.focusedAfterDismiss).toBe(false);
      expect(dismissResult.ceAfterDismiss).toBe('false');
      expect(dismissResult.hudWhileHolding).toBe(true);
      expect(dismissResult.startsDuringHold).toBe(1);
      expect(dismissResult.stopsAfterRelease).toBe(1);
      if (dismissResult.hasMicBtn) {
        expect(dismissResult.primesAfterMic).toBe(1);
      }

      // 5. Chromium instant response + pending glow + vertical scroll cancel + rapid Tap1->Tap2->Hold3 + buffered transcript replay + slide-right edit typing
      const rapidResult = await page.evaluate(async ({ x, y }) => {
        const el = document.querySelector('.controls-input') as HTMLElement;
        el.textContent = '';
        el.blur();
        await new Promise((r) => setTimeout(r, 20));

        // 5a. Vertical scroll (>40px dy) during pending cancels prime without starting voice or focusing
        const primes0 = (window as any).__voiceCalls.prime;
        const cancels0 = (window as any).__voiceCalls.cancelPrime;
        const starts0 = (window as any).__voiceCalls.start;
        el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 10, pointerType: 'touch', isPrimary: true, button: 0, buttons: 1 }));
        await new Promise((r) => setTimeout(r, 25));
        const pendingStyle = getComputedStyle(el);
        const pendingTouchAction = pendingStyle.touchAction;
        const pendingShadow = pendingStyle.boxShadow;
        el.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, clientX: x, clientY: y + 60, pointerId: 10, pointerType: 'touch', isPrimary: true, button: 0, buttons: 1 }));
        el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, clientX: x, clientY: y + 60, pointerId: 10, pointerType: 'touch', isPrimary: true, button: 0, buttons: 0 }));
        await new Promise((r) => setTimeout(r, 20));
        const scrollOutcome = {
          primed: (window as any).__voiceCalls.prime - primes0,
          cancelled: (window as any).__voiceCalls.cancelPrime - cancels0,
          starts: (window as any).__voiceCalls.start - starts0,
          focused: document.activeElement === el,
          ce: el.getAttribute('contenteditable'),
          pendingTouchAction,
          pendingShadow,
        };

        // 5b. Rapid Tap1 (25ms) -> Tap2 (85ms) -> immediate Hold3 (370ms) with buffered transcript replay & instant HUD backdrop
        (window as any).__sentCommands = [];
        const haptic0 = (window as any).__voiceCalls.haptic;
        for (const [pid, dur] of [[11, 25], [12, 85]] as const) {
          el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: pid, pointerType: 'touch', isPrimary: true, button: 0, buttons: 1 }));
          await new Promise((r) => setTimeout(r, dur));
          el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: pid, pointerType: 'touch', isPrimary: true, button: 0, buttons: 0 }));
          await new Promise((r) => setTimeout(r, 10));
          el.blur();
          await new Promise((r) => setTimeout(r, 10));
        }

        const startsBeforeHold3 = (window as any).__voiceCalls.start;
        (window as any).__voiceCalls.nextStartResult = true;
        (window as any).__voiceCalls.nextBufferedText = '首字秒出';
        el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 13, pointerType: 'touch', isPrimary: true, button: 0, buttons: 1 }));
        await new Promise((r) => setTimeout(r, 370));
        const hud = document.querySelector('.voice-hold-hud') as HTMLElement | null;
        const hudPhase = hud?.getAttribute('data-phase');
        const hudTransition = hud ? getComputedStyle(hud).transitionProperty : '';
        const hudTranscript = hud?.querySelector('.voice-hold-hud-transcript')?.textContent ?? '';
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 13, pointerType: 'touch', isPrimary: true, button: 0, buttons: 0 }));
        await new Promise((r) => setTimeout(r, 340));

        // 5c. Slide right -> edit opens VoiceOverlay with transcript without sending
        el.textContent = '';
        el.blur();
        await new Promise((r) => setTimeout(r, 20));
        (window as any).__voiceCalls.nextBufferedText = '右滑编辑';
        el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 14, pointerType: 'touch', isPrimary: true, button: 0, buttons: 1 }));
        await new Promise((r) => setTimeout(r, 370));
        window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, clientX: x + 75, clientY: y, pointerId: 14, pointerType: 'touch', isPrimary: true, button: 0, buttons: 1 }));
        await new Promise((r) => setTimeout(r, 20));
        const editZone = document.querySelector('.voice-hold-hud')?.getAttribute('data-zone');
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, clientX: x + 75, clientY: y, pointerId: 14, pointerType: 'touch', isPrimary: true, button: 0, buttons: 0 }));
        await new Promise((r) => setTimeout(r, 40));
        const overlayEl = document.querySelector('.mock-voice-overlay') as HTMLElement | null;

        return {
          scrollOutcome,
          hapticsFired: (window as any).__voiceCalls.haptic - haptic0,
          startsOnHold3: (window as any).__voiceCalls.start - startsBeforeHold3,
          hudPhase,
          hudTransition,
          hudTranscript,
          sentCount: (window as any).__sentCommands.length,
          sentText: (window as any).__sentCommands[0]?.payload?.text ?? '',
          editZone,
          overlayInitialText: overlayEl?.getAttribute('data-initial-text') ?? '',
        };
      }, { x: cx, y: cy });

      expect(rapidResult.scrollOutcome.primed).toBe(1);
      expect(rapidResult.scrollOutcome.cancelled).toBe(1);
      expect(rapidResult.scrollOutcome.starts).toBe(0);
      expect(rapidResult.scrollOutcome.focused).toBe(false);
      expect(rapidResult.scrollOutcome.ce).toBe('false');
      expect(rapidResult.scrollOutcome.pendingTouchAction).toBe('manipulation');
      expect(rapidResult.scrollOutcome.pendingShadow).not.toBe('none');

      expect(rapidResult.hapticsFired).toBeGreaterThanOrEqual(2);
      expect(rapidResult.startsOnHold3).toBe(2); // Hold3 + Edit hold
      expect(rapidResult.hudPhase).toBe('recording');
      expect(rapidResult.hudTransition).not.toContain('background');
      expect(rapidResult.hudTranscript).toContain('首字秒出');
      expect(rapidResult.sentCount).toBe(1);
      expect(rapidResult.sentText).toBe('首字秒出');
      expect(rapidResult.editZone).toBe('edit');
      expect(rapidResult.overlayInitialText).toBe('右滑编辑');

      await context.close();
    } finally {
      await browser.close();
    }
  });

  it('programmatic focus intents (pendingPrefillText, quick fill, external inputRef) exit read-only mode on mobile while guarding active voice holds', async () => {
    const inputRef: { current: HTMLDivElement | null } = { current: null };
    const onPendingPrefillApplied = vi.fn();
    const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    const quickData = makeQuickData();

    const { rerender } = render(
      <SessionControls
        ws={ws}
        activeSession={makeSession()}
        quickData={quickData}
        inputRef={inputRef as any}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
        pendingPrefillText={null}
        onPendingPrefillApplied={onPendingPrefillApplied}
      />,
    );

    const input = document.querySelector('.controls-input') as HTMLDivElement;
    expect(input.getAttribute('contenteditable')).toBe('false');
    expect(document.activeElement).not.toBe(input);

    // 1. pendingPrefillText enters editable typing state & focuses
    rerender(
      <SessionControls
        ws={ws}
        activeSession={makeSession()}
        quickData={quickData}
        inputRef={inputRef as any}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
        pendingPrefillText="reply text"
        onPendingPrefillApplied={onPendingPrefillApplied}
      />,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(onPendingPrefillApplied).toHaveBeenCalledTimes(1);
    expect(input.textContent).toBe('reply text');
    expect(input.getAttribute('contenteditable')).toBe('true');
    expect(document.activeElement).toBe(input);

    // Clear prefill prop as parent does on onPendingPrefillApplied
    rerender(
      <SessionControls
        ws={ws}
        activeSession={makeSession()}
        quickData={quickData}
        inputRef={inputRef as any}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
        pendingPrefillText={null}
        onPendingPrefillApplied={onPendingPrefillApplied}
      />,
    );

    // 2. Blur returns mobile composer to unfocused read-only voice-ready state
    input.blur();
    fireEvent.blur(input);
    await vi.advanceTimersByTimeAsync(0);
    expect(input.getAttribute('contenteditable')).toBe('false');
    expect(document.activeElement).not.toBe(input);

    // 3. External inputRef via focusComposerElement enters editable state when idle
    const focusSpy = vi.spyOn(input, 'focus');
    expect(focusComposerElement(inputRef.current, { moveCursorToEnd: true })).toBe(true);
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
    focusSpy.mockRestore();
    await vi.advanceTimersByTimeAsync(0);
    expect(input.getAttribute('contenteditable')).toBe('true');
    expect(document.activeElement).toBe(input);

    // Returns false when focus is blocked/refused so element is not activeElement
    input.blur();
    fireEvent.blur(input);
    await vi.advanceTimersByTimeAsync(0);
    const noopFocusSpy = vi.spyOn(input, 'focus').mockImplementation(() => {});
    expect(focusComposerElement(inputRef.current)).toBe(false);
    noopFocusSpy.mockRestore();

    // 4. Blur again -> 240ms hold locks to read-only and refuses focusComposerElement interruption
    input.blur();
    fireEvent.blur(input);
    await vi.advanceTimersByTimeAsync(0);
    expect(input.getAttribute('contenteditable')).toBe('false');
    dispatchPointer(input, 'pointerdown', 180);
    expect(focusComposerElement(inputRef.current)).toBe(false);
    await vi.advanceTimersByTimeAsync(350);
    expect(document.querySelector('.voice-hold-hud')).not.toBeNull();
    expect(input.getAttribute('contenteditable')).toBe('false');
    expect(readInlineWebkitUserModify(input)).toBe('read-only');
    expect(focusComposerElement(inputRef.current)).toBe(false);
    expect(input.getAttribute('contenteditable')).toBe('false');

    // Release hold in center/cancel -> returns cleanly to unfocused read-only voice-ready state
    dispatchPointer(input, 'pointercancel', 180);
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('.voice-hold-hud')).toBeNull();
    expect(input.getAttribute('contenteditable')).toBe('false');

    // 5. Short tap still restores contenteditable="true" + focus after round trip
    dispatchPointer(input, 'pointerdown', 180);
    await vi.advanceTimersByTimeAsync(25);
    dispatchPointer(input, 'pointerup', 180);
    await vi.advanceTimersByTimeAsync(0);
    expect(input.getAttribute('contenteditable')).toBe('true');
    expect(document.activeElement).toBe(input);
  });

  it('cancelling (even with stalled start/stop) passes abort:true and never deadlocks immediate re-hold, short-tap typing, or click focus', async () => {
    voiceMock.startListening.mockImplementationOnce(() => new Promise<boolean>(() => {}));
    voiceMock.stopListening.mockImplementationOnce(() => new Promise<void>(() => {}));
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

    const input = document.querySelector('.controls-input') as HTMLElement;

    // 1. Hold 240ms while startListening stalls -> slide left into Cancel -> release
    dispatchPointer(input, 'pointerdown', 200);
    await vi.advanceTimersByTimeAsync(350);
    expect(voiceMock.startListening).toHaveBeenCalledTimes(1);
    dispatchPointer(input, 'pointermove', 110);
    await vi.advanceTimersByTimeAsync(0);
    dispatchPointer(input, 'pointerup', 110);
    await vi.advanceTimersByTimeAsync(0);

    expect(voiceMock.stopListening).toHaveBeenCalledWith({ abort: true });
    expect(document.querySelector('.voice-hold-hud')).toBeNull();
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();

    // Blur back to voice-ready unfocused state, then immediately re-hold even though previous start/stop never settled
    input.blur();
    fireEvent.blur(input);
    await vi.advanceTimersByTimeAsync(100);

    // 2. Immediately re-hold EVEN THOUGH previous start/stop never settled -> works immediately!
    dispatchPointer(input, 'pointerdown', 200);
    await vi.advanceTimersByTimeAsync(350);
    expect(voiceMock.startListening).toHaveBeenCalledTimes(2);
    expect(document.querySelector('.voice-hold-hud')).not.toBeNull();
    dispatchPointer(input, 'pointermove', 110);
    dispatchPointer(input, 'pointerup', 110);
    await vi.advanceTimersByTimeAsync(0);

    // 3. Immediately short-tap (<100ms) -> restores contenteditable="true", focuses, and typing works cleanly
    dispatchPointer(input, 'pointerdown', 180);
    await vi.advanceTimersByTimeAsync(90);
    dispatchPointer(input, 'pointerup', 180);
    await vi.advanceTimersByTimeAsync(0);
    expect(input.getAttribute('contenteditable')).toBe('true');
    expect(document.activeElement).toBe(input);
    input.textContent = 'Typed after cancel';
    fireEvent.input(input);
    expect(input.textContent).toBe('Typed after cancel');

    // 4. Blur back to voice-ready -> click fallback also unlocks contenteditable="true" and focuses
    input.blur();
    fireEvent.blur(input);
    await vi.advanceTimersByTimeAsync(100);
    expect(input.getAttribute('contenteditable')).toBe('false');
    fireEvent.click(input);
    await vi.advanceTimersByTimeAsync(0);
    expect(input.getAttribute('contenteditable')).toBe('true');
    expect(document.activeElement).toBe(input);
  });

  it('never blocks short-tap or click-to-type while a prior send drain is still settling, while still protecting its final tail from overlapping holds', async () => {
    let releaseDrain!: () => void;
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

    const input = document.querySelector('.controls-input') as HTMLElement;
    dispatchPointer(input, 'pointerdown', 180);
    await vi.advanceTimersByTimeAsync(350);
    const firstResult = voiceMock.partialHandler!;
    firstResult('partial phrase');
    voiceMock.stopListening.mockImplementationOnce(async () => {
      await new Promise<void>((r) => { releaseDrain = r; });
      firstResult('final drained phrase');
    });
    dispatchPointer(input, 'pointerup', 180);
    await vi.advanceTimersByTimeAsync(0);

    // While send drain is still running: short tap (<100ms) immediately enters typing mode
    dispatchPointer(input, 'pointerdown', 180);
    await vi.advanceTimersByTimeAsync(90);
    dispatchPointer(input, 'pointerup', 180);
    await vi.advanceTimersByTimeAsync(0);
    expect(input.getAttribute('contenteditable')).toBe('true');
    expect(document.activeElement).toBe(input);

    // Subsequent focused taps/moves while the old send drain is still settling must stay native
    // without blurring or re-arming post-hold click suppression
    dispatchPointer(input, 'pointerdown', 180);
    dispatchPointer(input, 'pointermove', 182);
    dispatchPointer(input, 'pointerup', 182);
    fireEvent.click(input, { button: 0, clientX: 182, clientY: 500 });
    await vi.advanceTimersByTimeAsync(0);
    expect(input.getAttribute('contenteditable')).toBe('true');
    expect(document.activeElement).toBe(input);

    // Release drain still delivers the first hold's final tail once without starting a second recording
    releaseDrain();
    await vi.advanceTimersByTimeAsync(300);
    expect(voiceMock.startListening).toHaveBeenCalledTimes(1);
    expect(ws.sendSessionCommand).toHaveBeenCalledTimes(1);
    expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
      text: 'final drained phrase',
    }));
  });

  it.each(['send', 'edit'] as const)('preserves finite slow %s final tail past 15s, prevents overlapping holds from stealing drain ownership, and keeps tap-to-type responsive', async (outcome) => {
    let completeStop!: () => void;
    voiceMock.stopListening.mockReturnValueOnce(new Promise<void>((resolve) => { completeStop = resolve; }));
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

    const input = document.querySelector('.controls-input') as HTMLElement;
    dispatchPointer(input, 'pointerdown', 180);
    await vi.advanceTimersByTimeAsync(350);
    expect(voiceMock.startListening).toHaveBeenCalledTimes(1);
    voiceMock.partialHandler?.('initial speech');
    if (outcome === 'edit') {
      dispatchPointer(input, 'pointermove', 260);
    }
    dispatchPointer(input, 'pointerup', outcome === 'edit' ? 260 : 180);

    // Advance past 15s (16s) before stop ACK & trailing final arrive
    await vi.advanceTimersByTimeAsync(16_000);
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();

    // Attempt an overlapping long hold during drain: unconditionally detaches prior drain, rescues text, and starts fresh hold
    dispatchPointer(input, 'pointerdown', 180, 500, 2);
    await vi.advanceTimersByTimeAsync(350);
    expect(voiceMock.startListening).toHaveBeenCalledTimes(2);
    voiceMock.partialHandler?.('second hold text');
    if (outcome === 'edit') {
      dispatchPointer(input, 'pointermove', 260, 500, 2);
    }
    dispatchPointer(input, 'pointerup', outcome === 'edit' ? 260 : 180, 500, 2);
    await vi.advanceTimersByTimeAsync(0);

    completeStop();
    await vi.advanceTimersByTimeAsync(outcome === 'send' ? 300 : 0);

    if (outcome === 'send') {
      expect(ws.sendSessionCommand).toHaveBeenCalledTimes(1);
      expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
        text: expect.stringContaining('second hold text'),
      }));
    } else {
      expect(document.querySelector('.mock-voice-overlay')?.getAttribute('data-initial-text')).toContain('initial speech');
    }
  });

  it('recovers orphaned leases after lostpointercapture or swallowed pointerup (new/reused pointerId, pending/slop/capture error, and click-to-type), while ignoring genuine 2nd-finger and trailing post-up lostpointercapture', async () => {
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

    const input = document.querySelector('.controls-input') as HTMLElement;

    // 1. Active hold -> genuine non-primary 2nd finger (isPrimary: false) MUST NOT steal/cancel active hold
    dispatchPointer(input, 'pointerdown', 180, 500, 1);
    await vi.advanceTimersByTimeAsync(350);
    expect(voiceMock.startListening).toHaveBeenCalledTimes(1);
    const secondFinger = new Event('pointerdown', { bubbles: true, cancelable: true });
    Object.assign(secondFinger, { clientX: 200, clientY: 500, pointerId: 2, button: 0, pointerType: 'touch', isPrimary: false });
    fireEvent(input, secondFinger);
    await vi.advanceTimersByTimeAsync(350);
    expect(voiceMock.startListening).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.voice-hold-hud')).not.toBeNull();

    // 2. Unexpected lostpointercapture (buttons=0) with swallowed pointerup -> next primary hold (pointerId=2) retires old hold & starts #2
    const lost = new Event('lostpointercapture', { bubbles: true, cancelable: false });
    Object.assign(lost, { pointerId: 1, pointerType: 'touch', isPrimary: true, buttons: 0 });
    fireEvent(input, lost);
    await vi.advanceTimersByTimeAsync(0);
    dispatchPointer(input, 'pointerdown', 180, 500, 2);
    await vi.advanceTimersByTimeAsync(350);
    expect(voiceMock.stopListening).toHaveBeenCalledWith({ abort: true });
    expect(voiceMock.startListening).toHaveBeenCalledTimes(2);

    // 3. Swallowed terminal event with NO lostpointercapture, then same/reused pointerId=2 -> recovers cleanly & starts #3
    dispatchPointer(input, 'pointerdown', 180, 500, 2);
    await vi.advanceTimersByTimeAsync(350);
    expect(voiceMock.startListening).toHaveBeenCalledTimes(3);

    // 4. lostpointercapture (buttons=0) -> direct fireEvent.click(input) unlocks contenteditable="true" & focuses
    const lost3 = new Event('lostpointercapture', { bubbles: true, cancelable: false });
    Object.assign(lost3, { pointerId: 2, pointerType: 'touch', isPrimary: true, buttons: 0 });
    fireEvent(input, lost3);
    await vi.advanceTimersByTimeAsync(0);
    fireEvent.click(input);
    await vi.advanceTimersByTimeAsync(0);
    expect(input.getAttribute('contenteditable')).toBe('true');
    expect(document.activeElement).toBe(input);
    input.textContent = 'Recovered via click';
    fireEvent.input(input);
    expect(input.textContent).toBe('Recovered via click');

    // Blur back to voice-ready state
    input.blur();
    fireEvent.blur(input);
    await vi.advanceTimersByTimeAsync(0);
    expect(input.getAttribute('contenteditable')).toBe('false');

    // 5. setPointerCapture failure + swallowed pending pointerup (<100ms) -> new primary tap still enters typing cleanly
    (input as any).setPointerCapture = () => { throw new Error('capture failed'); };
    dispatchPointer(input, 'pointerdown', 180, 500, 4);
    await vi.advanceTimersByTimeAsync(20); // no pointerup!
    dispatchPointer(input, 'pointerdown', 180, 500, 4);
    await vi.advanceTimersByTimeAsync(90);
    dispatchPointer(input, 'pointerup', 180, 500, 4);
    await vi.advanceTimersByTimeAsync(0);
    expect(input.getAttribute('contenteditable')).toBe('true');
    expect(document.activeElement).toBe(input);
    expect(voiceMock.startListening).toHaveBeenCalledTimes(3);

    // Blur back -> trailing lostpointercapture after normal pointerup MUST NOT abort send drain
    input.blur();
    fireEvent.blur(input);
    let releaseSendDrain!: () => void;
    voiceMock.stopListening.mockImplementationOnce(async () => {
      await new Promise<void>((r) => { releaseSendDrain = r; });
      voiceMock.partialHandler?.('tail survives trailing lostcapture');
    });
    dispatchPointer(input, 'pointerdown', 180, 500, 5);
    await vi.advanceTimersByTimeAsync(350);
    expect(voiceMock.startListening).toHaveBeenCalledTimes(4);
    dispatchPointer(input, 'pointerup', 180, 500, 5);
    const trailingLost = new Event('lostpointercapture', { bubbles: true, cancelable: false });
    Object.assign(trailingLost, { pointerId: 5, pointerType: 'touch', isPrimary: true, buttons: 0 });
    fireEvent(input, trailingLost);
    releaseSendDrain();
    await vi.advanceTimersByTimeAsync(300);
    expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
      text: 'Recovered via click tail survives trailing lostcapture',
    }));
  });

  it('defers setPointerCapture until hold activates, promotes horizontal slide-hold right after 280ms tap-guard, keeps focused native-editable vs unfocused 350ms distinct, and invokes passive prewarm', async () => {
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

    const input = document.querySelector('.controls-input') as HTMLElement;
    const setPointerCaptureSpy = vi.fn();
    (input as any).setPointerCapture = setPointerCaptureSpy;

    // passive prewarm ran on mobile voice-ready mount without prompting permission
    expect(voiceMock.prewarm).toHaveBeenCalledWith({ requestPermission: false });
    voiceMock.prewarm.mockClear();

    // 1. pointerdown does NOT re-prewarm on every tap and does NOT call setPointerCapture during pending phase
    dispatchPointer(input, 'pointerdown', 180, 500, 1);
    expect(voiceMock.prewarm).not.toHaveBeenCalled();
    expect(setPointerCaptureSpy).not.toHaveBeenCalled();

    // 2. Horizontal slide (>=24px) past 180ms debounce does NOT prematurely fire inside <280ms single-tap guard; promotes cleanly at 280ms (<350ms) even if setPointerCapture throws
    setPointerCaptureSpy.mockImplementationOnce(() => { throw new Error('unsupported'); });
    await vi.advanceTimersByTimeAsync(185);
    dispatchPointer(input, 'pointermove', 206, 502, 1); // dx = +26, dy = +2
    expect(voiceMock.startListening).not.toHaveBeenCalled();
    expect(setPointerCaptureSpy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(90); // total 275ms — still guarded
    expect(voiceMock.startListening).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5); // total 280ms — slide-intent promotes early (<350ms stationary / focused untouched)
    expect(setPointerCaptureSpy).toHaveBeenCalledWith(1);
    expect(voiceMock.startListening).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.voice-hold-hud')).not.toBeNull();
    dispatchPointer(input, 'pointermove', 110, 502, 1); // slide left -> cancel
    dispatchPointer(input, 'pointerup', 110, 502, 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(document.activeElement).not.toBe(input);
    expect(input.getAttribute('contenteditable')).toBe('false');

    // 3. Focused composer NEVER triggers voice capture or applies touch/selection locks (100% native selection/IME/copy-paste)
    dispatchPointer(input, 'pointerdown', 180, 500, 2);
    await vi.advanceTimersByTimeAsync(60);
    dispatchPointer(input, 'pointerup', 180, 500, 2);
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute('contenteditable')).toBe('true');

    dispatchPointer(input, 'pointerdown', 180, 500, 3);
    await vi.advanceTimersByTimeAsync(500);
    expect(voiceMock.startListening).toHaveBeenCalledTimes(1); // NEVER triggered while already focused
    expect(document.querySelector('.voice-hold-hud')).toBeNull();
    expect(document.querySelector('.controls-composer-voice-pending')).toBeNull();
    expect(document.querySelector('.controls-composer-voice-holding')).toBeNull();
    expect(input.getAttribute('contenteditable')).toBe('true');
    expect(input.style.userSelect).toBe('');
    expect(input.style.getPropertyValue('-webkit-touch-callout')).toBe('');
    expect(document.activeElement).toBe(input);
    const selectEv = new Event('selectstart', { bubbles: true, cancelable: true });
    const ctxEv = new Event('contextmenu', { bubbles: true, cancelable: true });
    expect(input.dispatchEvent(selectEv)).toBe(true);
    expect(input.dispatchEvent(ctxEv)).toBe(true);
    dispatchPointer(input, 'pointerup', 180, 500, 3);
    await vi.advanceTimersByTimeAsync(0);
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute('contenteditable')).toBe('true');
  });

  it('guarantees click-to-type fallback across every failed or pre-recording aborted hold path without hijacking strong vertical scroll or explicit slide-to-cancel', async () => {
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

    const input = document.querySelector('.controls-input') as HTMLElement;
    const resetToUnfocused = async () => {
      input.blur();
      fireEvent.blur(input);
      await vi.advanceTimersByTimeAsync(0);
      expect(input.getAttribute('contenteditable')).toBe('false');
    };

    // 1. Small movement slop (<40px vertical scroll, <90ms) aborts pending hold and falls back to typing focus
    dispatchPointer(input, 'pointerdown', 180, 500, 1);
    await vi.advanceTimersByTimeAsync(40);
    dispatchPointer(input, 'pointermove', 204, 504, 1); // dist ~24.3 > 18 slop
    expect(voiceMock.startListening).not.toHaveBeenCalled();
    expect(input.getAttribute('contenteditable')).toBe('true');
    expect(document.activeElement).toBe(input);
    dispatchPointer(input, 'pointerup', 204, 504, 1);
    await resetToUnfocused();

    // 2. Strong vertical scroll swipe (>=40px vertical & vertical-dominant) aborts without popping open keyboard
    dispatchPointer(input, 'pointerdown', 180, 500, 2);
    await vi.advanceTimersByTimeAsync(40);
    dispatchPointer(input, 'pointermove', 182, 452, 2); // dy = -48
    expect(voiceMock.startListening).not.toHaveBeenCalled();
    expect(input.getAttribute('contenteditable')).toBe('false');
    expect(document.activeElement).not.toBe(input);

    // 3. Pending pointercancel (<175ms) falls back cleanly to typing focus
    dispatchPointer(input, 'pointerdown', 180, 500, 3);
    await vi.advanceTimersByTimeAsync(80);
    dispatchPointer(input, 'pointercancel', 180, 500, 3);
    expect(voiceMock.startListening).not.toHaveBeenCalled();
    expect(input.getAttribute('contenteditable')).toBe('true');
    expect(document.activeElement).toBe(input);
    await resetToUnfocused();

    // 4. pointercancel while startListening is still starting (!didStartRecording) aborts cleanly and focuses composer
    let resolvePendingStart!: (ok: boolean) => void;
    voiceMock.startListening.mockImplementationOnce(() => new Promise<boolean>((r) => { resolvePendingStart = r; }));
    dispatchPointer(input, 'pointerdown', 180, 500, 4);
    await vi.advanceTimersByTimeAsync(350);
    expect(voiceMock.startListening).toHaveBeenCalledTimes(1);
    dispatchPointer(input, 'pointercancel', 180, 500, 4);
    await vi.advanceTimersByTimeAsync(0);
    expect(input.getAttribute('contenteditable')).toBe('true');
    expect(document.activeElement).toBe(input);
    resolvePendingStart(false);
    await vi.advanceTimersByTimeAsync(0);
    await resetToUnfocused();

    // 5. Hold during prior slow drain unconditionally rescues recoverable text, detaches drain, and starts fresh immediately
    let resolveSlowStop!: () => void;
    voiceMock.stopListening.mockImplementationOnce(() => new Promise<void>((r) => { resolveSlowStop = r; }));
    dispatchPointer(input, 'pointerdown', 180, 500, 5);
    await vi.advanceTimersByTimeAsync(350);
    voiceMock.partialHandler?.('first drain phrase');
    dispatchPointer(input, 'pointerup', 180, 500, 5);
    await vi.advanceTimersByTimeAsync(0);

    dispatchPointer(input, 'pointerdown', 180, 500, 6);
    await vi.advanceTimersByTimeAsync(350);
    expect(voiceMock.startListening).toHaveBeenCalledTimes(3); // immediately started 3rd hold!
    expect(document.querySelector('.voice-hold-error-banner')).toBeNull();
    dispatchPointer(input, 'pointerup', 180, 500, 6);
    resolveSlowStop();
    await vi.advanceTimersByTimeAsync(300);
    await resetToUnfocused();

    // 6. startListening rejecting or firing permission_denied immediately falls back to typing focus
    voiceMock.startListening.mockRejectedValueOnce(new Error('permission_denied'));
    dispatchPointer(input, 'pointerdown', 180, 500, 7);
    await vi.advanceTimersByTimeAsync(350);
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('.voice-hold-error-banner')).not.toBeNull();
    expect(input.getAttribute('contenteditable')).toBe('true');
    expect(document.activeElement).toBe(input);
    dispatchPointer(input, 'pointerup', 180, 500, 7);
    await vi.advanceTimersByTimeAsync(0);
    expect(input.getAttribute('contenteditable')).toBe('true');
    expect(document.activeElement).toBe(input);
  });

  it('fixes Round 1 F1 & F2: restores click focus on lostpointercapture/cancel before recording starts and keeps <=140ms slide-drifted taps safe', async () => {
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

    const input = document.querySelector('.controls-input') as HTMLElement;
    const dispatchPrimaryPointer = (
      el: EventTarget,
      type: string,
      clientX: number,
      clientY: number,
      pointerId: number,
      buttons: number,
    ) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, { clientX, clientY, pointerId, pointerType: 'touch', isPrimary: true, button: 0, buttons });
      fireEvent(el, event);
    };
    const resetToUnfocused = async () => {
      input.blur();
      fireEvent.blur(input);
      await vi.advanceTimersByTimeAsync(0);
      expect(input.getAttribute('contenteditable')).toBe('false');
    };

    // F1-A: lostpointercapture during starting (!didStartRecording, buttons=0 from blur/setPointerCapture)
    // must keep the hold alive on window listeners; window pointerup completes/sends once started,
    // and only actual start failure falls back to typing focus.
    let resolveLateStart!: (ok: boolean) => void;
    voiceMock.startListening.mockImplementationOnce((
      onResult: (partial: string) => void,
      onListeningChange?: (listening: boolean) => void,
      onError?: (error: string) => void,
    ) => {
      voiceMock.partialHandler = onResult;
      voiceMock.listeningHandler = onListeningChange ?? null;
      voiceMock.errorHandler = onError ?? null;
      return new Promise<boolean>((r) => { resolveLateStart = r; });
    });
    dispatchPrimaryPointer(input, 'pointerdown', 180, 500, 11, 1);
    await vi.advanceTimersByTimeAsync(350);
    expect(voiceMock.startListening).toHaveBeenCalledTimes(1);
    dispatchPrimaryPointer(input, 'lostpointercapture', 180, 500, 11, 0);
    await vi.advanceTimersByTimeAsync(0);
    // Hold stays alive on window listeners even though lostpointercapture had buttons=0
    expect(document.querySelector('.voice-hold-hud')).not.toBeNull();
    expect(voiceMock.stopListening).not.toHaveBeenCalled();
    resolveLateStart(true);
    voiceMock.listeningHandler?.(true);
    voiceMock.partialHandler?.('captured despite lostpointercapture');
    await vi.advanceTimersByTimeAsync(0);
    dispatchPrimaryPointer(window, 'pointerup', 180, 500, 11, 0);
    await vi.advanceTimersByTimeAsync(300);
    expect(voiceMock.stopListening).toHaveBeenCalled();
    expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
      text: 'captured despite lostpointercapture',
    }));
    expect(input.getAttribute('contenteditable')).toBe('false');
    expect(document.activeElement).not.toBe(input);

    // F1-A2: If start actually fails (resolve(false)) while captureLost=true, still restores focus cleanly
    let resolveFailStart!: (ok: boolean) => void;
    voiceMock.startListening.mockImplementationOnce(() => new Promise<boolean>((r) => { resolveFailStart = r; }));
    dispatchPrimaryPointer(input, 'pointerdown', 180, 500, 110, 1);
    await vi.advanceTimersByTimeAsync(350);
    dispatchPrimaryPointer(input, 'lostpointercapture', 180, 500, 110, 0);
    resolveFailStart(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(input.getAttribute('contenteditable')).toBe('true');
    expect(document.activeElement).toBe(input);
    expect(document.querySelector('.voice-hold-hud')).toBeNull();
    await resetToUnfocused();

    // F1-B: lostpointercapture during pending (!tx, buttons=0) is non-terminal: keeps hold alive on window listeners,
    // adopts at 350ms, while window short-tap pointerup/cancel or direct click still focuses composer cleanly
    voiceMock.startListening.mockClear();
    dispatchPrimaryPointer(input, 'pointerdown', 180, 500, 12, 1);
    await vi.advanceTimersByTimeAsync(50);
    dispatchPrimaryPointer(input, 'lostpointercapture', 180, 500, 12, 0);
    await vi.advanceTimersByTimeAsync(300); // 50 + 300 = 350ms
    expect(voiceMock.startListening).toHaveBeenCalledTimes(1);
    dispatchPrimaryPointer(window, 'pointerup', 180, 500, 12, 0);
    await vi.advanceTimersByTimeAsync(0);
    await resetToUnfocused();

    // Pending lostpointercapture at 50ms + window short-tap pointerup at 70ms silently cancels & focuses
    voiceMock.startListening.mockClear();
    dispatchPrimaryPointer(input, 'pointerdown', 180, 500, 13, 1);
    await vi.advanceTimersByTimeAsync(50);
    dispatchPrimaryPointer(input, 'lostpointercapture', 180, 500, 13, 0);
    await vi.advanceTimersByTimeAsync(20);
    dispatchPrimaryPointer(window, 'pointerup', 180, 500, 13, 0);
    await vi.advanceTimersByTimeAsync(200);
    expect(voiceMock.startListening).not.toHaveBeenCalled();
    expect(input.getAttribute('contenteditable')).toBe('true');
    expect(document.activeElement).toBe(input);
    await resetToUnfocused();

    // Pending orphaned lostpointercapture (no pointerup) + direct click retires & focuses
    voiceMock.startListening.mockClear();
    dispatchPrimaryPointer(input, 'pointerdown', 180, 500, 14, 1);
    await vi.advanceTimersByTimeAsync(50);
    dispatchPrimaryPointer(input, 'lostpointercapture', 180, 500, 14, 0);
    fireEvent.click(input);
    await vi.advanceTimersByTimeAsync(200);
    expect(voiceMock.startListening).not.toHaveBeenCalled();
    expect(input.getAttribute('contenteditable')).toBe('true');
    expect(document.activeElement).toBe(input);
    await resetToUnfocused();

    // F1-C: startListening fails (resolve(false)) / rejects / emits error AFTER sliding into cancel zone while !didStartRecording -> STILL focuses!
    for (const [idx, failMode] of (['resolveFalse', 'reject', 'onErrorFalse'] as const).entries()) {
      const pid = 20 + idx;
      if (failMode === 'resolveFalse') {
        voiceMock.startListening.mockResolvedValueOnce(false);
      } else if (failMode === 'reject') {
        voiceMock.startListening.mockRejectedValueOnce(new Error('permission_denied'));
      } else {
        voiceMock.startListening.mockImplementationOnce(async (_r, _l, onError) => {
          onError?.('permission_denied');
          return false;
        });
      }
      dispatchPrimaryPointer(input, 'pointerdown', 180, 500, pid, 1);
      await vi.advanceTimersByTimeAsync(350);
      // Slide into cancel zone BEFORE or AFTER startListening fails while !didStartRecording
      dispatchPrimaryPointer(input, 'pointermove', 90, 500, pid, 1);
      await vi.advanceTimersByTimeAsync(0);
      expect(input.getAttribute('contenteditable')).toBe('true');
      expect(document.activeElement).toBe(input);
      dispatchPrimaryPointer(input, 'pointerup', 90, 500, pid, 0);
      await vi.advanceTimersByTimeAsync(0);
      expect(input.getAttribute('contenteditable')).toBe('true');
      expect(document.activeElement).toBe(input);
      await resetToUnfocused();
    }

    // F1-D: Positive control — AFTER didStartRecording=true, lostpointercapture + window slide-to-cancel keeps composer unfocused
    voiceMock.stopListening.mockClear();
    dispatchPrimaryPointer(input, 'pointerdown', 180, 500, 30, 1);
    await vi.advanceTimersByTimeAsync(350);
    expect(document.querySelector('.voice-hold-hud')).not.toBeNull();
    dispatchPrimaryPointer(input, 'lostpointercapture', 180, 500, 30, 0);
    await vi.advanceTimersByTimeAsync(0);
    // Recording stays alive on window listener
    expect(document.querySelector('.voice-hold-hud')).not.toBeNull();
    expect(input.getAttribute('contenteditable')).toBe('false');
    dispatchPrimaryPointer(window, 'pointermove', 90, 500, 30, 1);
    dispatchPrimaryPointer(window, 'pointerup', 90, 500, 30, 0);
    await vi.advanceTimersByTimeAsync(0);
    expect(voiceMock.stopListening).toHaveBeenCalled();
    expect(input.getAttribute('contenteditable')).toBe('false');
    expect(document.activeElement).not.toBe(input);

    // F2: <280ms or <24px taps with thumb drift (dx=14, 15, 18, 22 across 185..275ms) MUST NEVER start voice & MUST focus cleanly without orphaned slide timers
    voiceMock.startListening.mockClear();
    for (const [idx, dx] of ([14, 15, 18, 22] as const).entries()) {
      const pid = 40 + idx;
      dispatchPrimaryPointer(input, 'pointerdown', 180, 500, pid, 1);
      await vi.advanceTimersByTimeAsync(185);
      dispatchPrimaryPointer(input, 'pointermove', 180 + dx, 501, pid, 1);
      expect(voiceMock.startListening).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(90); // total 275ms — still inside single-tap guard
      expect(voiceMock.startListening).not.toHaveBeenCalled();
      dispatchPrimaryPointer(input, 'pointerup', 180 + dx, 501, pid, 0);
      await vi.advanceTimersByTimeAsync(200); // verify slide timer was cleared and never fires orphaned
      expect(voiceMock.startListening).not.toHaveBeenCalled();
      expect(input.getAttribute('contenteditable')).toBe('true');
      expect(document.activeElement).toBe(input);
      await resetToUnfocused();
    }
  });

  it('fixes Round 2 F1-R2 with real VoiceInput: async Web Speech not-allowed after synchronous rec.start() restores focus, while actual audiostart + cancel keeps keyboard closed and fences stale sessions', async () => {
    const realVoice = await vi.importActual<typeof import('../../src/components/VoiceInput.js')>('../../src/components/VoiceInput.js');
    const instances: Array<{
      onstart?: () => void;
      onaudiostart?: () => void;
      onresult?: (e: any) => void;
      onerror?: (e: any) => void;
      onend?: () => void;
      start: () => void;
      stop: () => void;
      abort: () => void;
    }> = [];
    class FakeSpeechRecognition {
      onstart?: () => void;
      onaudiostart?: () => void;
      onresult?: (e: any) => void;
      onerror?: (e: any) => void;
      onend?: () => void;
      start = vi.fn();
      stop = vi.fn();
      abort = vi.fn();
      constructor() {
        instances.push(this);
      }
    }

    const origIsAvailable = voiceMock.isAvailable.getMockImplementation();
    const origPrewarm = voiceMock.prewarm.getMockImplementation();
    const origStart = voiceMock.startListening.getMockImplementation();
    const origStop = voiceMock.stopListening.getMockImplementation();
    const origLevel = voiceMock.onAudioLevel.getMockImplementation();

    vi.stubGlobal('Capacitor', { isNativePlatform: () => false });
    vi.stubGlobal('SpeechRecognition', FakeSpeechRecognition);
    voiceMock.isAvailable.mockImplementation((...a: Parameters<typeof realVoice.isAvailable>) => realVoice.isAvailable(...a));
    voiceMock.prewarm.mockImplementation((...a: Parameters<typeof realVoice.prewarm>) => realVoice.prewarm(...a));
    voiceMock.startListening.mockImplementation((...a: Parameters<typeof realVoice.startListening>) => realVoice.startListening(...a));
    voiceMock.stopListening.mockImplementation((...a: Parameters<typeof realVoice.stopListening>) => realVoice.stopListening(...a));
    voiceMock.onAudioLevel.mockImplementation((...a: Parameters<typeof realVoice.onAudioLevel>) => realVoice.onAudioLevel(...a));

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

      const input = document.querySelector('.controls-input') as HTMLElement;
      const resetToUnfocused = async () => {
        input.blur();
        fireEvent.blur(input);
        await vi.advanceTimersByTimeAsync(0);
        expect(input.getAttribute('contenteditable')).toBe('false');
      };

      // 1. Auditor exact counterexample: 175ms -> rec.start() returns without onstart/onaudiostart -> 176ms async not-allowed -> pointerup -> error banner, no send, CE=true & focused!
      dispatchPointer(input, 'pointerdown', 180, 500, 1);
      await vi.advanceTimersByTimeAsync(350);
      expect(instances).toHaveLength(1);
      expect(instances[0].start).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      instances[0].onerror?.({ error: 'not-allowed' });
      await vi.advanceTimersByTimeAsync(0);
      dispatchPointer(input, 'pointerup', 180, 500, 1);
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('.voice-hold-error-banner')).not.toBeNull();
      expect(ws.sendSessionCommand).not.toHaveBeenCalled();
      expect(input.getAttribute('contenteditable')).toBe('true');
      expect(document.activeElement).toBe(input);
      await resetToUnfocused();

      // 2. Stale old rec1.onstart/onaudiostart firing after new session starts MUST NOT taint rec2 -> async not-allowed on rec2 STILL focuses!
      dispatchPointer(input, 'pointerdown', 180, 500, 2);
      await vi.advanceTimersByTimeAsync(350);
      expect(instances).toHaveLength(2);
      instances[0].onstart?.();
      instances[0].onaudiostart?.();
      instances[1].onerror?.({ error: 'service-not-allowed' });
      await vi.advanceTimersByTimeAsync(0);
      dispatchPointer(input, 'pointerup', 180, 500, 2);
      await vi.advanceTimersByTimeAsync(0);
      expect(input.getAttribute('contenteditable')).toBe('true');
      expect(document.activeElement).toBe(input);
      await resetToUnfocused();

      // 3. Positive control: actual rec.onaudiostart fires -> genuine capture -> slide left into cancel & release keeps keyboard closed (CE=false, unfocused)
      dispatchPointer(input, 'pointerdown', 180, 500, 3);
      await vi.advanceTimersByTimeAsync(350);
      expect(instances).toHaveLength(3);
      instances[2].onaudiostart?.();
      dispatchPointer(input, 'pointermove', 90, 500, 3);
      dispatchPointer(input, 'pointerup', 90, 500, 3);
      await vi.advanceTimersByTimeAsync(0);
      expect(instances[2].abort).toHaveBeenCalled();
      expect(input.getAttribute('contenteditable')).toBe('false');
      expect(document.activeElement).not.toBe(input);
      expect(ws.sendSessionCommand).not.toHaveBeenCalled();
    } finally {
      await realVoice.stopListening({ abort: true });
      vi.unstubAllGlobals();
      if (origIsAvailable) voiceMock.isAvailable.mockImplementation(origIsAvailable);
      if (origPrewarm) voiceMock.prewarm.mockImplementation(origPrewarm);
      if (origStart) voiceMock.startListening.mockImplementation(origStart);
      if (origStop) voiceMock.stopListening.mockImplementation(origStop);
      if (origLevel) voiceMock.onAudioLevel.mockImplementation(origLevel);
    }
  });

  it('tapping unfocused composer with existing text moves caret to END and prevents compat mousedown reset, while focused taps keep caret undisturbed and active hold tolerates pre-start lostpointercapture', async () => {
    voiceMock.startListening.mockImplementation(async (
      onResult: (partial: string) => void,
      onListeningChange?: (listening: boolean) => void,
      onError?: (error: string) => void,
    ) => {
      voiceMock.partialHandler = onResult;
      voiceMock.listeningHandler = onListeningChange ?? null;
      voiceMock.errorHandler = onError ?? null;
      return true;
    });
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

    const dispatchPrimary = (el: EventTarget, type: string, clientX = 180, clientY = 500, pointerId = 1, buttons = 1) => {
      const ev = new Event(type, { bubbles: true, cancelable: true }) as PointerEvent;
      Object.assign(ev, { clientX, clientY, pointerId, button: 0, pointerType: 'touch', isPrimary: true, buttons });
      return fireEvent(el, ev);
    };
    const input = document.querySelector('.controls-input') as HTMLElement;
    input.textContent = 'hello world';

    // 1. Short touch tap on unfocused composer puts caret at END (11) and shields compat mousedown targeting input itself
    dispatchPrimary(input, 'pointerdown', 10, 500, 21, 1);
    await vi.advanceTimersByTimeAsync(50);
    dispatchPrimary(input, 'pointerup', 10, 500, 21, 0);
    await vi.advanceTimersByTimeAsync(0);
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute('contenteditable')).toBe('true');
    const selAfterTap = window.getSelection();
    expect(selAfterTap?.isCollapsed).toBe(true);
    expect(selAfterTap?.focusNode).toBe(input);
    expect(selAfterTap?.focusOffset).toBe(input.childNodes.length);

    const compatMouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    input.dispatchEvent(compatMouseDown);
    expect(compatMouseDown.defaultPrevented).toBe(true);
    expect(window.getSelection()?.focusNode).toBe(input);
    expect(window.getSelection()?.focusOffset).toBe(input.childNodes.length);

    // 2. While already focused, user moves caret into middle of text and taps -> caret stays at offset 3 (NOT reset to end)
    const range = document.createRange();
    const textNode = input.firstChild as Text;
    range.setStart(textNode, 3);
    range.collapse(true);
    selAfterTap?.removeAllRanges();
    selAfterTap?.addRange(range);
    dispatchPrimary(input, 'pointerdown', 40, 500, 22, 1);
    dispatchPrimary(input, 'pointerup', 40, 500, 22, 0);
    fireEvent.click(input);
    await vi.advanceTimersByTimeAsync(0);
    expect(window.getSelection()?.focusOffset).toBe(3);

    // 3. After blurring back to unfocused voice-ready, active hold whose lostpointercapture fires with buttons=1 BEFORE didStartRecording keeps recording alive
    input.blur();
    fireEvent.blur(input);
    await vi.advanceTimersByTimeAsync(100);
    expect(input.getAttribute('contenteditable')).toBe('false');

    dispatchPrimary(input, 'pointerdown', 180, 500, 23, 1);
    await vi.advanceTimersByTimeAsync(350);
    expect(voiceMock.startListening).toHaveBeenCalledTimes(1);
    dispatchPrimary(input, 'lostpointercapture', 180, 500, 23, 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('.voice-hold-hud')).not.toBeNull();
    expect(voiceMock.stopListening).not.toHaveBeenCalled();

    voiceMock.listeningHandler?.(true);
    voiceMock.partialHandler?.('voice text ok');
    dispatchPrimary(input, 'pointerup', 180, 500, 23, 0);
    await vi.advanceTimersByTimeAsync(300);
    expect(ws.sendSessionCommand).toHaveBeenCalledTimes(1);
  });

  it('moves caret to END on initial mobile tap even when VoiceInput is unavailable and focus runs before click, while keeping subsequent middle taps and desktop clicks native', async () => {
    voiceMock.isAvailable.mockReturnValue(false);
    const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    const { rerender } = render(
      <SessionControls
        ws={ws}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );

    const dispatchPrimary = (el: EventTarget, type: string, clientX = 10, clientY = 500, pointerId = 31) => {
      const ev = new Event(type, { bubbles: true, cancelable: true }) as PointerEvent;
      Object.assign(ev, { clientX, clientY, pointerId, button: 0, pointerType: 'touch', isPrimary: true, buttons: type === 'pointerup' ? 0 : 1 });
      return fireEvent(el, ev);
    };

    const input = document.querySelector('.controls-input') as HTMLElement;
    expect(input.getAttribute('contenteditable')).toBe('true');
    input.textContent = 'line 1\nexisting message';
    const textNode = input.firstChild as Text;

    // 1. Real mobile tap order when VoiceInput unavailable: pointerdown -> pointerup -> native mousedown/focus at offset 0 -> click
    dispatchPrimary(input, 'pointerdown', 10, 500, 31);
    dispatchPrimary(input, 'pointerup', 10, 500, 31);
    input.focus();
    const sel = window.getSelection();
    const zeroRange = document.createRange();
    zeroRange.setStart(textNode, 0);
    zeroRange.collapse(true);
    sel?.removeAllRanges();
    sel?.addRange(zeroRange);
    fireEvent.focus(input);
    fireEvent.click(input);
    await vi.advanceTimersByTimeAsync(0);

    expect(document.activeElement).toBe(input);
    expect(window.getSelection()?.focusNode).toBe(input);
    expect(window.getSelection()?.focusOffset).toBe(input.childNodes.length);

    // 2. Subsequent tap while already focused keeps tapped middle offset (e.g. 5) intact
    const midRange = document.createRange();
    midRange.setStart(textNode, 5);
    midRange.collapse(true);
    sel?.removeAllRanges();
    sel?.addRange(midRange);
    dispatchPrimary(input, 'pointerdown', 40, 500, 32);
    dispatchPrimary(input, 'pointerup', 40, 500, 32);
    fireEvent.click(input);
    await vi.advanceTimersByTimeAsync(0);
    expect(window.getSelection()?.focusOffset).toBe(5);

    // 3. Desktop positive control: unfocused click at middle offset MUST NOT jump caret to end
    input.blur();
    fireEvent.blur(input);
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    rerender(
      <SessionControls
        ws={ws}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
      />,
    );
    fireEvent.pointerDown(input, { clientX: 40, clientY: 500, pointerId: 33, button: 0, pointerType: 'mouse', isPrimary: true });
    input.focus();
    const desktopMid = document.createRange();
    desktopMid.setStart(textNode, 4);
    desktopMid.collapse(true);
    sel?.removeAllRanges();
    sel?.addRange(desktopMid);
    fireEvent.focus(input);
    fireEvent.click(input);
    await vi.advanceTimersByTimeAsync(0);
    expect(window.getSelection()?.focusNode).toBe(textNode);
    expect(window.getSelection()?.focusOffset).toBe(4);
  });

  it('recovers hold-to-talk when soft keyboard dismisses without blur while leaving hardware-keyboard and open-IME focus untouched', async () => {
    const origVV = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    const origInnerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight');
    const vv = new EventTarget() as EventTarget & { height: number; offsetTop: number };
    vv.height = 844;
    vv.offsetTop = 0;
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: vv });

    voiceMock.startListening.mockImplementation(async (
      onResult: (partial: string) => void,
      onListeningChange?: (listening: boolean) => void,
      onError?: (error: string) => void,
    ) => {
      voiceMock.partialHandler = onResult;
      voiceMock.listeningHandler = onListeningChange ?? null;
      voiceMock.errorHandler = onError ?? null;
      onListeningChange?.(true);
      return true;
    });

    try {
      const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
      const { unmount } = render(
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
      expect(input.getAttribute('contenteditable')).toBe('false');
      const sendTouchPointer = (target: EventTarget, type: string, pointerId: number, buttons: number) => {
        const ev = new Event(type, { bubbles: true, cancelable: true });
        Object.assign(ev, { clientX: 120, clientY: 500, pointerId, button: 0, buttons, pointerType: 'touch', isPrimary: true });
        fireEvent(target, ev);
      };

      // 1. Tap to open edit mode; hardware keyboard + synchronous browser-chrome resize (844 -> 780 -> 844) must NEVER auto-blur
      sendTouchPointer(input, 'pointerdown', 1, 1);
      await vi.advanceTimersByTimeAsync(40);
      sendTouchPointer(input, 'pointerup', 1, 0);
      await vi.advanceTimersByTimeAsync(0);
      expect(document.activeElement).toBe(input);
      expect(input.getAttribute('contenteditable')).toBe('true');

      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 780 });
      vv.height = 780;
      window.dispatchEvent(new Event('resize'));
      vv.dispatchEvent(new Event('resize'));
      await vi.advanceTimersByTimeAsync(250);
      expect(document.activeElement).toBe(input);
      expect(input.getAttribute('contenteditable')).toBe('true');

      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
      vv.height = 844;
      window.dispatchEvent(new Event('resize'));
      vv.dispatchEvent(new Event('resize'));
      await vi.advanceTimersByTimeAsync(250);
      expect(document.activeElement).toBe(input);
      expect(input.getAttribute('contenteditable')).toBe('true');

      // 2. Soft keyboard opens (844 -> 500) and resizes candidate bar (500 -> 470): must remain focused & editable
      vv.height = 500;
      vv.dispatchEvent(new Event('resize'));
      vv.height = 470;
      vv.dispatchEvent(new Event('resize'));
      await vi.advanceTimersByTimeAsync(250);
      expect(document.activeElement).toBe(input);
      expect(input.getAttribute('contenteditable')).toBe('true');

      // Long press while keyboard is open still stays native (must NOT hijack to voice)
      sendTouchPointer(input, 'pointerdown', 2, 1);
      await vi.advanceTimersByTimeAsync(250);
      expect(voiceMock.startListening).not.toHaveBeenCalled();
      sendTouchPointer(input, 'pointerup', 2, 0);

      // 3. WebKit delayed height update on dismiss: resize fires BEFORE vv.height flips back to 844 (no 2nd event)
      vv.dispatchEvent(new Event('resize')); // vv.height is still 470 when event arrives
      vv.height = 844; // geometry updates asynchronously after callback without a second resize event
      await vi.advanceTimersByTimeAsync(250);
      expect(document.activeElement).not.toBe(input);
      expect(input.getAttribute('contenteditable')).toBe('false');

      // Subsequent hold-to-talk works cleanly and sends transcript
      sendTouchPointer(input, 'pointerdown', 3, 1);
      await vi.advanceTimersByTimeAsync(350);
      expect(voiceMock.startListening).toHaveBeenCalledTimes(1);
      voiceMock.partialHandler?.('recovered after keyboard dismiss');
      sendTouchPointer(window, 'pointerup', 3, 0);
      await vi.advanceTimersByTimeAsync(300);
      expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
        text: 'recovered after keyboard dismiss',
      }));

      // 4. Cleanup cancels pending settle timer/frames on unmount without calling blur after unmount
      sendTouchPointer(input, 'pointerdown', 4, 1);
      await vi.advanceTimersByTimeAsync(40);
      sendTouchPointer(input, 'pointerup', 4, 0);
      await vi.advanceTimersByTimeAsync(0);
      vv.height = 500;
      vv.dispatchEvent(new Event('resize'));
      await vi.advanceTimersByTimeAsync(250);
      const blurSpy = vi.spyOn(input, 'blur');
      vv.dispatchEvent(new Event('resize')); // queues rAF + 200ms settle timer
      vv.height = 844;
      unmount();
      await vi.advanceTimersByTimeAsync(250);
      expect(blurSpy).not.toHaveBeenCalled();
    } finally {
      if (origVV) Object.defineProperty(window, 'visualViewport', origVV);
      else Reflect.deleteProperty(window, 'visualViewport');
      if (origInnerHeight) Object.defineProperty(window, 'innerHeight', origInnerHeight);
      else Reflect.deleteProperty(window, 'innerHeight');
    }
  });

  it('keeps composer focused and editable across Android adjustResize (staggered & simultaneous) and restores hold-to-talk only when dismissed', async () => {
    const origVV = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    const origInnerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight');
    const vv = new EventTarget() as EventTarget & { height: number; offsetTop: number };
    vv.height = 900;
    vv.offsetTop = 0;
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: vv });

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

      const input = document.querySelector('.controls-input') as HTMLElement;
      expect(input.getAttribute('contenteditable')).toBe('false');
      const sendTouchPointer = (target: EventTarget, type: string, pointerId: number, buttons: number) => {
        const ev = new Event(type, { bubbles: true, cancelable: true });
        Object.assign(ev, { clientX: 120, clientY: 500, pointerId, button: 0, buttons, pointerType: 'touch', isPrimary: true });
        fireEvent(target, ev);
      };

      // 1. Android staggered adjustResize: tap -> vv shrinks first (900 -> 550) -> innerHeight catches up (900 -> 550)
      sendTouchPointer(input, 'pointerdown', 1, 1);
      await vi.advanceTimersByTimeAsync(40);
      sendTouchPointer(input, 'pointerup', 1, 0);
      await vi.advanceTimersByTimeAsync(0);
      expect(document.activeElement).toBe(input);
      expect(input.getAttribute('contenteditable')).toBe('true');

      vv.height = 550;
      vv.dispatchEvent(new Event('resize'));
      await vi.advanceTimersByTimeAsync(250);
      expect(document.activeElement).toBe(input);
      expect(input.getAttribute('contenteditable')).toBe('true');

      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 550 });
      window.dispatchEvent(new Event('resize'));
      vv.dispatchEvent(new Event('resize'));
      await vi.advanceTimersByTimeAsync(250);
      expect(document.activeElement).toBe(input);
      expect(input.getAttribute('contenteditable')).toBe('true');

      // Real keyboard dismissal restores Hold-to-Talk
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 });
      vv.height = 900;
      window.dispatchEvent(new Event('resize'));
      vv.dispatchEvent(new Event('resize'));
      await vi.advanceTimersByTimeAsync(250);
      expect(document.activeElement).not.toBe(input);
      expect(input.getAttribute('contenteditable')).toBe('false');

      // 2. Android simultaneous adjustResize: both shrink together (900 -> 550), then dismiss (550 -> 900)
      sendTouchPointer(input, 'pointerdown', 2, 1);
      await vi.advanceTimersByTimeAsync(40);
      sendTouchPointer(input, 'pointerup', 2, 0);
      await vi.advanceTimersByTimeAsync(0);
      expect(document.activeElement).toBe(input);
      expect(input.getAttribute('contenteditable')).toBe('true');

      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 550 });
      vv.height = 550;
      window.dispatchEvent(new Event('resize'));
      vv.dispatchEvent(new Event('resize'));
      await vi.advanceTimersByTimeAsync(250);
      expect(document.activeElement).toBe(input);
      expect(input.getAttribute('contenteditable')).toBe('true');

      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 });
      vv.height = 900;
      window.dispatchEvent(new Event('resize'));
      vv.dispatchEvent(new Event('resize'));
      await vi.advanceTimersByTimeAsync(250);
      expect(document.activeElement).not.toBe(input);
      expect(input.getAttribute('contenteditable')).toBe('false');

      // 3. iOS Safari URL-bar collapse/restore (760/760 -> 810/460 -> 760/760) must keep edit active while open and restore Hold-to-Talk on dismiss
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 760 });
      vv.height = 760;
      window.dispatchEvent(new Event('resize'));
      vv.dispatchEvent(new Event('resize'));
      await vi.advanceTimersByTimeAsync(250);

      sendTouchPointer(input, 'pointerdown', 3, 1);
      await vi.advanceTimersByTimeAsync(40);
      sendTouchPointer(input, 'pointerup', 3, 0);
      await vi.advanceTimersByTimeAsync(0);
      expect(document.activeElement).toBe(input);
      expect(input.getAttribute('contenteditable')).toBe('true');

      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 810 });
      vv.height = 460;
      window.dispatchEvent(new Event('resize'));
      vv.dispatchEvent(new Event('resize'));
      await vi.advanceTimersByTimeAsync(250);
      expect(document.activeElement).toBe(input);
      expect(input.getAttribute('contenteditable')).toBe('true');

      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 760 });
      vv.height = 760;
      window.dispatchEvent(new Event('resize'));
      vv.dispatchEvent(new Event('resize'));
      await vi.advanceTimersByTimeAsync(250);
      expect(document.activeElement).not.toBe(input);
      expect(input.getAttribute('contenteditable')).toBe('false');
    } finally {
      if (origVV) Object.defineProperty(window, 'visualViewport', origVV);
      else Reflect.deleteProperty(window, 'visualViewport');
      if (origInnerHeight) Object.defineProperty(window, 'innerHeight', origInnerHeight);
      else Reflect.deleteProperty(window, 'innerHeight');
    }
  });

  it('tracks honest starting -> listening -> recognizing -> ended transitions and never freezes HUD on zero-level recognition when backend stops', async () => {
    voiceMock.startListening.mockImplementation(async (
      onResult: (partial: string) => void,
      onListeningChange?: (listening: boolean) => void,
      onError?: (error: string) => void,
    ) => {
      voiceMock.partialHandler = onResult;
      voiceMock.listeningHandler = onListeningChange ?? null;
      voiceMock.errorHandler = onError ?? null;
      return true;
    });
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

    const input = document.querySelector('.controls-input') as HTMLElement;
    const resetToUnfocused = async () => {
      input.blur();
      fireEvent.blur(input);
      await vi.advanceTimersByTimeAsync(0);
      expect(input.getAttribute('contenteditable')).toBe('false');
    };

    // 1. Before listening(true) arrives: starting phase shows spinner + starting/preparing hints (never release_to_send, fake recognizing, or active robot)
    dispatchPointer(input, 'pointerdown', 180, 500, 1);
    await vi.advanceTimersByTimeAsync(350);
    const hud = document.querySelector('.voice-hold-hud') as HTMLElement;
    expect(hud).not.toBeNull();
    expect(hud.getAttribute('data-phase')).toBe('starting');
    expect(hud.querySelector('.voice-hold-starting-spinner')).not.toBeNull();
    expect(hud.querySelector('.voice-hold-hud-recognizing.is-starting')?.textContent).toContain('voice.starting');
    expect(hud.querySelector('.voice-hold-hud-transcript.is-starting')?.textContent).toContain('voice.preparing_wait');
    expect(hud.querySelector('.voice-hold-hud-active-hint')?.textContent).toBe('voice.preparing_wait');
    expect(hud.querySelector('.voice-hold-hud-waveform.is-starting')).not.toBeNull();
    expect(hud.textContent).not.toContain('voice.recognizing');
    expect(hud.textContent).not.toContain('voice.speak_now');
    expect(hud.textContent).not.toContain('voice.buffering_hint');
    expect(hud.querySelector('.voice-streaming-robot-cursor.is-active')).toBeNull();
    expect(hud.querySelector('.voice-hold-hud-waveform.is-ambient-wave')).toBeNull();

    // Model loading state surfaces voice.loading_model cleanly while still in starting
    voiceMock.modelLoadingHandler?.(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(hud.querySelector('.voice-hold-hud-recognizing.is-starting')?.textContent).toContain('voice.loading_model');
    expect(hud.querySelector('.voice-hold-hud-transcript.is-starting')?.textContent).toContain('voice.loading_model');
    expect(hud.querySelector('.voice-hold-hud-active-hint')?.textContent).toBe('voice.preparing_wait');

    // Sliding to cancel/edit during starting still updates zone hint cleanly
    dispatchPointer(input, 'pointermove', 90, 500, 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(hud.querySelector('.voice-hold-hud-active-hint')?.textContent).toBe('voice.release_to_cancel');
    dispatchPointer(input, 'pointermove', 180, 500, 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(hud.querySelector('.voice-hold-hud-active-hint')?.textContent).toBe('voice.preparing_wait');

    // 2. listening(true) (< 120ms): transitions to recording without duplicate 20ms ready haptic, shows listening + speak_now + release_to_send + ambient wave
    voiceMock.modelLoadingHandler?.(false);
    voiceMock.listeningHandler?.(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(vibrate.mock.calls.filter(([ms]) => ms === 20)).toHaveLength(1);
    expect(hud.getAttribute('data-phase')).toBe('recording');
    expect(hud.querySelector('.voice-hold-starting-spinner')).toBeNull();
    expect(hud.textContent).toContain('voice.listening');
    expect(hud.textContent).toContain('voice.speak_now');
    expect(hud.querySelector('.voice-hold-hud-active-hint')?.textContent).toBe('voice.release_to_send');
    expect(hud.querySelector('.voice-hold-hud-waveform.is-starting')).toBeNull();
    expect(hud.querySelector('.voice-hold-hud-waveform.is-ambient-wave')).not.toBeNull();

    // Real audioLevel disables CSS ambient wave and activates recognizing + live bars
    voiceMock.levelHandler?.(0.5);
    await vi.advanceTimersByTimeAsync(0);
    expect(hud.querySelector('.voice-hold-hud-waveform.is-ambient-wave')).toBeNull();
    expect(hud.textContent).toContain('voice.recognizing');
    expect(hud.querySelector('.voice-streaming-robot-cursor.is-active')).not.toBeNull();

    // 3. Backend emits listening(false) cleanly while finger still held -> HUD stops lying, switches to ended / no_speech, flattens bars
    voiceMock.listeningHandler?.(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(hud.getAttribute('data-phase')).toBe('ended');
    expect(hud.textContent).toContain('voice.no_speech');
    expect(hud.textContent).not.toContain('voice.recognizing');
    expect(hud.textContent).not.toContain('voice.buffering_hint');
    expect(hud.querySelector('.voice-streaming-robot-cursor.is-active')).toBeNull();
    expect(hud.querySelector('.voice-hold-hud-waveform.is-ended')).not.toBeNull();
    expect(hud.querySelector('.voice-hold-hud-waveform.is-ambient-wave')).toBeNull();
    Array.from(hud.querySelectorAll('.voice-hold-hud-bar')).forEach((bar) => {
      const match = /scaleY\(([^)]+)\)/.exec((bar as HTMLElement).style.transform);
      expect(match ? parseFloat(match[1]!) * 27 : NaN).toBeCloseTo(5, 2);
    });

    // Slide to cancel after ended still updates zone and closes cleanly without sending
    dispatchPointer(input, 'pointermove', 90, 500, 1);
    expect(hud.getAttribute('data-zone')).toBe('cancel');
    dispatchPointer(input, 'pointerup', 90, 500, 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('.voice-hold-hud')).toBeNull();
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();

    // 4. Premature listening(false) while still in starting (!didStartRecording) fails cleanly with banner & restores typing focus
    dispatchPointer(input, 'pointerdown', 180, 500, 2);
    await vi.advanceTimersByTimeAsync(350);
    voiceMock.listeningHandler?.(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('.voice-hold-hud')).toBeNull();
    expect(document.querySelector('.voice-hold-error-banner')).not.toBeNull();
    expect(input.getAttribute('contenteditable')).toBe('true');
    expect(document.activeElement).toBe(input);
    dispatchPointer(input, 'pointerup', 180, 500, 2);
    await resetToUnfocused();

    // 5. Delayed readiness (>= 120ms wait in starting) emits a second light haptic to confirm user may start speaking
    vibrate.mockClear();
    dispatchPointer(input, 'pointerdown', 180, 500, 3);
    await vi.advanceTimersByTimeAsync(350);
    expect(vibrate).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(150);
    voiceMock.listeningHandler?.(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(vibrate).toHaveBeenCalledTimes(2);
    expect(document.querySelector('.voice-hold-hud')?.getAttribute('data-phase')).toBe('recording');
    dispatchPointer(input, 'pointermove', 90, 500, 3);
    dispatchPointer(input, 'pointerup', 90, 500, 3);
    await vi.advanceTimersByTimeAsync(0);
    await resetToUnfocused();
  });

  it('bounds unconfirmed starting phase via startup timeout, promotes on partial speech, and recovers cleanly for immediate retry', async () => {
    voiceMock.startListening.mockImplementation(async (
      onResult: (partial: string) => void,
      onListeningChange?: (listening: boolean) => void,
      onError?: (error: string) => void,
    ) => {
      voiceMock.partialHandler = onResult;
      voiceMock.listeningHandler = onListeningChange ?? null;
      voiceMock.errorHandler = onError ?? null;
      // Intentionally simulate backend resolving true without emitting onListeningChange(true)
      return true;
    });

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

    const input = document.querySelector('.controls-input') as HTMLElement;
    const resetToUnfocused = async () => {
      input.blur();
      fireEvent.blur(input);
      await vi.advanceTimersByTimeAsync(0);
      expect(input.getAttribute('contenteditable')).toBe('false');
    };

    // 1. Stuck in 'starting' with never-firing listening(true) fails cleanly after VOICE_HOLD_START_TIMEOUT_MS (10s)
    dispatchPointer(input, 'pointerdown', 180, 500, 1);
    await vi.advanceTimersByTimeAsync(350);
    const hud = document.querySelector('.voice-hold-hud') as HTMLElement;
    expect(hud).not.toBeNull();
    expect(hud.getAttribute('data-phase')).toBe('starting');

    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(voiceMock.stopListening).toHaveBeenCalledWith({ abort: true });
    expect(document.querySelector('.voice-hold-hud')).toBeNull();
    expect(document.querySelector('.voice-hold-error-banner')?.textContent).toBe('voice.error');
    expect(input.getAttribute('contenteditable')).toBe('true');
    expect(document.activeElement).toBe(input);

    // Late release after timeout does not crash or re-open HUD; blurring allows immediate next hold
    dispatchPointer(input, 'pointerup', 180, 500, 1);
    await resetToUnfocused();

    // 2. Partial speech arriving while still in 'starting' promotes phase to 'recording' and cancels timeout
    dispatchPointer(input, 'pointerdown', 180, 500, 2);
    await vi.advanceTimersByTimeAsync(350);
    const hud2 = document.querySelector('.voice-hold-hud') as HTMLElement;
    expect(hud2.getAttribute('data-phase')).toBe('starting');

    voiceMock.partialHandler?.('hello mobile');
    await vi.advanceTimersByTimeAsync(0);
    expect(hud2.getAttribute('data-phase')).toBe('recording');
    expect(hud2.textContent).toContain('hello mobile');

    // Advancing past 10s now MUST NOT fail because capture already promoted to 'recording'
    await vi.advanceTimersByTimeAsync(10_500);
    expect(document.querySelector('.voice-hold-hud')?.getAttribute('data-phase')).toBe('recording');

    dispatchPointer(input, 'pointerup', 180, 500, 2);
    await vi.advanceTimersByTimeAsync(300);
    expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
      text: 'hello mobile',
    }));
  });

  it('retired cancelled hold startPromise false/reject cannot disarm next hold 10s starting watchdog (F1)', async () => {
    vi.useFakeTimers();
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
      const input = document.querySelector('.controls-input') as HTMLElement;
      const runScenario = async (
        settleA: (resolve: (v: boolean) => void, reject: (err: unknown) => void) => void,
        pointerBase: number,
      ) => {
        expect(input.getAttribute('contenteditable')).toBe('false');
        // Hold A starts and leaves its startListening promise pending
        let resolveA!: (v: boolean) => void;
        let rejectA!: (err: unknown) => void;
        const startPromiseA = new Promise<boolean>((resolve, reject) => {
          resolveA = resolve;
          rejectA = reject;
        });
        voiceMock.startListening.mockReturnValueOnce(startPromiseA);

        dispatchPointer(input, 'pointerdown', 180, 500, pointerBase);
        await vi.advanceTimersByTimeAsync(350);
        expect(document.querySelector('.voice-hold-hud')?.getAttribute('data-phase')).toBe('starting');

        // User slides left into cancel zone and releases pointer -> Hold A cancelled while startPromiseA is pending
        dispatchPointer(input, 'pointermove', 30, 500, pointerBase);
        await vi.advanceTimersByTimeAsync(0);
        dispatchPointer(input, 'pointerup', 30, 500, pointerBase);
        await vi.advanceTimersByTimeAsync(0);
        expect(voiceMock.stopListening).toHaveBeenCalledWith({ abort: true });
        expect(document.querySelector('.voice-hold-hud')).toBeNull();

        // Pre-recording cancel restores typing focus; blur back to unfocused voice-ready mode for Hold B
        input.blur();
        fireEvent.blur(input);
        await vi.advanceTimersByTimeAsync(0);

        // Hold B starts: startListening resolves true, but no listeningState/partial event arrives yet (stays 'starting')
        expect(input.getAttribute('contenteditable')).toBe('false');
        voiceMock.startListening.mockResolvedValueOnce(true);
        dispatchPointer(input, 'pointerdown', 180, 500, pointerBase + 1);
        await vi.advanceTimersByTimeAsync(350);
        const hudB = document.querySelector('.voice-hold-hud') as HTMLElement;
        expect(hudB?.getAttribute('data-phase')).toBe('starting');

        // Stale Hold A startPromise now resolves false / rejects late
        settleA(resolveA, rejectA);
        await vi.advanceTimersByTimeAsync(0);

        // Hold B must still be in 'starting' with its 10s watchdog intact (not failed by A, not disarmed!)
        expect(document.querySelector('.voice-hold-hud')?.getAttribute('data-phase')).toBe('starting');
        await vi.advanceTimersByTimeAsync(10_000);

        // B's 10s watchdog MUST fire cleanly instead of hanging permanently on 'starting'
        expect(document.querySelector('.voice-hold-hud')).toBeNull();
        expect(document.querySelector('.voice-hold-error-banner')?.textContent).toBe('voice.error');

        dispatchPointer(input, 'pointerup', 180, 500, pointerBase + 1);
        input.blur();
        fireEvent.blur(input);
        await vi.advanceTimersByTimeAsync(0);
      };

      await runScenario((resolve) => resolve(false), 10);
      await runScenario((_resolve, reject) => reject(new Error('late A reject')), 20);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps HUD & transcript bubble alive in data-phase="draining" while stopListening drains, updates trailing partials live, animates progressive drop-into-composer over 300ms, then sends', async () => {
    let releaseStop!: () => void;
    voiceMock.stopListening.mockImplementationOnce(() => new Promise<void>((r) => { releaseStop = r; }));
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

    const composer = document.querySelector('.controls-composer') as HTMLElement;
    const input = document.querySelector('.controls-input') as HTMLElement;
    vi.spyOn(input, 'getBoundingClientRect').mockReturnValue({
      x: 16, y: 740, left: 16, top: 740, right: 336, bottom: 788, width: 320, height: 48, toJSON: () => ({}),
    } as DOMRect);

    dispatchPointer(input, 'pointerdown', 180, 500, 1);
    await vi.advanceTimersByTimeAsync(350);
    voiceMock.listeningHandler?.(true);
    voiceMock.partialHandler?.('初始语音');
    await vi.advanceTimersByTimeAsync(0);

    const hud = document.querySelector('.voice-hold-hud') as HTMLElement;
    const transcriptEl = hud.querySelector('.voice-hold-hud-transcript') as HTMLElement;
    expect(transcriptEl.textContent).toBe('初始语音');
    vi.spyOn(transcriptEl, 'getBoundingClientRect').mockReturnValue({
      x: 40, y: 240, left: 40, top: 240, right: 320, bottom: 300, width: 280, height: 60, toJSON: () => ({}),
    } as DOMRect);

    // Release finger while stopListening is still pending -> MUST remain open in data-phase="draining"
    dispatchPointer(input, 'pointerup', 180, 500, 1);
    await vi.advanceTimersByTimeAsync(0);

    expect(composer.classList.contains('controls-composer-voice-holding')).toBe(false);
    expect(document.querySelector('.voice-hold-hud')).toBe(hud);
    expect(hud.getAttribute('data-phase')).toBe('draining');
    expect(hud.classList.contains('is-dropping')).toBe(false);
    expect(hud.querySelector('.voice-hold-hud-recognizing.is-recognizing')).not.toBeNull();
    expect(hud.querySelector('.voice-recognizing-dots')).not.toBeNull();
    expect(transcriptEl.textContent).toBe('初始语音');
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();

    // Late trailing partial arrives during draining -> bubble updates live
    voiceMock.partialHandler?.('初始语音 加上末尾识别词');
    await vi.advanceTimersByTimeAsync(0);
    expect(transcriptEl.textContent).toBe('初始语音 加上末尾识别词');
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();

    // stopListening resolves -> transitions to data-phase="dropping" (.is-dropping) sliding down toward composer (764 - 270 = 494px)
    releaseStop();
    await vi.advanceTimersByTimeAsync(0);

    expect(document.querySelector('.voice-hold-hud')).toBe(hud);
    expect(hud.getAttribute('data-phase')).toBe('dropping');
    expect(hud.classList.contains('is-dropping')).toBe(true);
    expect(hud.style.getPropertyValue('--voice-drop-y')).toBe('494px');
    expect(composer.classList.contains('controls-composer-voice-dropping')).toBe(true);
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();

    // Still dropping at 299ms
    await vi.advanceTimersByTimeAsync(299);
    expect(document.querySelector('.voice-hold-hud')?.getAttribute('data-phase')).toBe('dropping');
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();

    // Completes at 300ms -> closes HUD and sends final text
    await vi.advanceTimersByTimeAsync(1);
    expect(document.querySelector('.voice-hold-hud')).toBeNull();
    expect(composer.classList.contains('controls-composer-voice-dropping')).toBe(false);
    expect(ws.sendSessionCommand).toHaveBeenCalledTimes(1);
    expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
      text: '初始语音 加上末尾识别词',
    }));
  });

  it('keeps draining HUD alive for edit release with trailing partials, skips drop on empty speech/unmount, and respects prefers-reduced-motion CSS & timing', async () => {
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

    // 1. Edit release: draining stays visible and updates trailing partials before opening VoiceOverlay
    let releaseEditStop!: () => void;
    voiceMock.stopListening.mockImplementationOnce(() => new Promise<void>((r) => { releaseEditStop = r; }));
    dispatchPointer(input, 'pointerdown', 160, 500, 1);
    await vi.advanceTimersByTimeAsync(350);
    voiceMock.listeningHandler?.(true);
    voiceMock.partialHandler?.('编辑草稿');
    dispatchPointer(input, 'pointermove', 240, 500, 1); // edit zone
    dispatchPointer(input, 'pointerup', 240, 500, 1);
    await vi.advanceTimersByTimeAsync(0);

    const editHud = document.querySelector('.voice-hold-hud') as HTMLElement;
    expect(editHud).not.toBeNull();
    expect(editHud.getAttribute('data-phase')).toBe('draining');
    voiceMock.partialHandler?.('编辑草稿 完整尾句');
    await vi.advanceTimersByTimeAsync(0);
    expect(editHud.querySelector('.voice-hold-hud-transcript')?.textContent).toBe('编辑草稿 完整尾句');
    expect(document.querySelector('.mock-voice-overlay')).toBeNull();

    releaseEditStop();
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('.voice-hold-hud')).toBeNull();
    expect(document.querySelector('.mock-voice-overlay')?.getAttribute('data-initial-text')).toBe('编辑草稿 完整尾句');
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();

    // Close overlay cleanly before next scenario (advance past Preact useEffect rAF flush)
    overlaySpy.lastProps?.onClose?.();
    await vi.advanceTimersByTimeAsync(50);
    expect(document.querySelector('.mock-voice-overlay')).toBeNull();

    // 2. Empty speech release in send zone closes cleanly without dropping or sending
    let releaseEmptyStop!: () => void;
    voiceMock.stopListening.mockImplementationOnce(() => new Promise<void>((r) => { releaseEmptyStop = r; }));
    dispatchPointer(input, 'pointerdown', 180, 500, 2);
    await vi.advanceTimersByTimeAsync(350);
    voiceMock.listeningHandler?.(true);
    dispatchPointer(input, 'pointerup', 180, 500, 2);
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('.voice-hold-hud')?.getAttribute('data-phase')).toBe('draining');
    releaseEmptyStop();
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('.voice-hold-hud')).toBeNull();
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();

    // 3. prefers-reduced-motion: reduce skips 300ms wait cleanly and sends immediately when drain finishes
    const matchMediaSpy = vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList);
    try {
      dispatchPointer(input, 'pointerdown', 180, 500, 3);
      await vi.advanceTimersByTimeAsync(350);
      voiceMock.listeningHandler?.(true);
      voiceMock.partialHandler?.('reduced motion voice');
      dispatchPointer(input, 'pointerup', 180, 500, 3);
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('.voice-hold-hud')).toBeNull();
      expect(ws.sendSessionCommand).toHaveBeenCalledTimes(1);
      expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
        text: 'reduced motion voice',
      }));
    } finally {
      matchMediaSpy.mockRestore();
    }

    // 4. Unmount mid-dropping clears 300ms timer cleanly and never fires stale handleVoiceSend
    let releaseDropUnmountStop!: () => void;
    voiceMock.stopListening.mockImplementationOnce(() => new Promise<void>((r) => { releaseDropUnmountStop = r; }));
    dispatchPointer(input, 'pointerdown', 180, 500, 4);
    await vi.advanceTimersByTimeAsync(350);
    voiceMock.listeningHandler?.(true);
    voiceMock.partialHandler?.('should cancel on unmount');
    dispatchPointer(input, 'pointerup', 180, 500, 4);
    await vi.advanceTimersByTimeAsync(0);
    releaseDropUnmountStop();
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('.voice-hold-hud')?.getAttribute('data-phase')).toBe('dropping');
    await vi.advanceTimersByTimeAsync(150);
    expect(ws.sendSessionCommand).toHaveBeenCalledTimes(1);
    view.unmount();
    await vi.advanceTimersByTimeAsync(500);
    expect(ws.sendSessionCommand).toHaveBeenCalledTimes(1);

    // 5. CSS keyframe progressive shrink (scale(1) -> scale(0.7) -> scale(0.46) -> scale(0.35) over 300ms) & reduced-motion disable rule
    const stylesPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/styles.css');
    const css = readFileSync(stylesPath, 'utf8');
    expect(css).toContain('@keyframes voice-hold-transcript-drop');
    expect(css).toContain('scale(0.7)');
    expect(css).toContain('scale(0.35)');
    expect(css).toContain('animation: voice-hold-transcript-drop 300ms');
    expect(css).toContain('.voice-hold-hud.is-dropping .voice-hold-hud-transcript');
  });

  it('retains dictated text, draft, and editable focus when a voice-hold send is blocked by an active or failed upload', async () => {
    let resolveUpload!: (value: { attachment: { daemonPath: string } }) => void;
    uploadFileMock.mockImplementation(() => new Promise((resolve) => {
      resolveUpload = resolve;
    }));
    const onComposerTextChange = vi.fn();
    const ws = {
      connected: true,
      send: vi.fn(),
      sendSessionCommand: vi.fn(),
      onMessage: vi.fn(() => () => {}),
      onDaemonCapabilitySnapshot: vi.fn(() => () => {}),
      getDaemonCapabilitySnapshot: vi.fn(() => null),
      isDaemonCapabilityStale: vi.fn(() => false),
    } as any;

    const outsideTarget = document.createElement('div');
    outsideTarget.className = 'chat-view';
    outsideTarget.tabIndex = -1;
    document.body.appendChild(outsideTarget);

    render(
      <SessionControls
        ws={ws}
        activeSession={{ ...makeSession(), name: 'deck_upload_voice' }}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        serverId="srv-1"
        onComposerTextChange={onComposerTextChange}
      />,
    );

    const input = document.querySelector('.controls-input') as HTMLDivElement;
    expect(input.getAttribute('enterkeyhint')).toBe('send');
    expect(input.getAttribute('contenteditable')).toBe('false');

    // Start an in-flight upload -> uploading === true
    fireEvent.paste(input, {
      clipboardData: {
        files: [new File(['payload'], 'pending.txt', { type: 'text/plain' })],
        getData: () => '',
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    expect(uploadFileMock).toHaveBeenCalledTimes(1);

    // 1. Empty initial composer: hold-to-talk touch dictation -> release in send zone while uploading
    dispatchPointer(input, 'pointerdown', 180, 500, 1);
    await vi.advanceTimersByTimeAsync(350);
    voiceMock.listeningHandler?.(true);
    voiceMock.partialHandler?.('上传期间语音');
    dispatchPointer(input, 'pointerup', 180, 500, 1);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(300);

    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
    expect(document.querySelector('.voice-hold-hud')).toBeNull();
    expect(document.body.textContent).toContain('upload.uploading');
    expect(input.textContent).toBe('上传期间语音');
    expect(sessionStorage.getItem('rcc_draft_session:deck_upload_voice')).toBe('上传期间语音');
    expect(onComposerTextChange).toHaveBeenLastCalledWith('上传期间语音');
    expect(input.getAttribute('contenteditable')).toBe('true');
    expect(document.activeElement).toBe(input);

    // Trailing touch compatibility mousedown/click within the 500ms shield must not steal focus back out
    const compatDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    outsideTarget.dispatchEvent(compatDown);
    expect(compatDown.defaultPrevented).toBe(true);
    const compatClick = new MouseEvent('click', { bubbles: true, cancelable: true });
    outsideTarget.dispatchEvent(compatClick);
    expect(compatClick.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(input);
    expect(document.body.textContent).toContain('upload.uploading');

    // IME Enter Send while still uploading retains text, warning, and active focus
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
    expect(input.textContent).toBe('上传期间语音');
    expect(input.getAttribute('contenteditable')).toBe('true');
    expect(document.activeElement).toBe(input);
    expect(document.body.textContent).toContain('upload.uploading');

    // Finish upload, then retry via mobile IME Enter Send -> delivers attachment + retained text
    resolveUpload({ attachment: { daemonPath: '/tmp/pending.txt' } });
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);

    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    expect(ws.sendSessionCommand).toHaveBeenCalledTimes(1);
    expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
      sessionName: 'deck_upload_voice',
      text: '#1:(/tmp/pending.txt) 上传期间语音',
    }));
    expect(input.textContent).toBe('');

    // 2. Non-empty baseText + new spoken transcript after another upload fails.
    uploadFileMock.mockRejectedValueOnce(new Error('upload failed'));
    input.textContent = '现有前缀';
    fireEvent.input(input);
    input.blur();
    fireEvent.blur(input);
    await vi.advanceTimersByTimeAsync(0);
    expect(input.getAttribute('contenteditable')).toBe('false');

    fireEvent.paste(input, {
      clipboardData: {
        files: [new File(['second'], 'second.txt', { type: 'text/plain' })],
        getData: () => '',
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    expect(uploadFileMock).toHaveBeenCalledTimes(2);
    const dismiss = screen.getByRole('button', { name: 'upload.dismiss_failure: second.txt' });

    dispatchPointer(input, 'pointerdown', 180, 500, 2);
    await vi.advanceTimersByTimeAsync(350);
    voiceMock.listeningHandler?.(true);
    voiceMock.partialHandler?.('追加指令');
    dispatchPointer(input, 'pointerup', 180, 500, 2);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(300);

    expect(ws.sendSessionCommand).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('upload.send_blocked_failed');
    expect(input.textContent).toBe('现有前缀 追加指令');
    expect(sessionStorage.getItem('rcc_draft_session:deck_upload_voice')).toBe('现有前缀 追加指令');
    expect(input.getAttribute('contenteditable')).toBe('true');
    expect(document.activeElement).toBe(input);

    await vi.advanceTimersByTimeAsync(500);
    fireEvent.click(dismiss);
    await vi.advanceTimersByTimeAsync(0);
    expect(screen.queryByRole('button', { name: 'upload.dismiss_failure: second.txt' })).toBeNull();
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    expect(ws.sendSessionCommand).toHaveBeenCalledTimes(2);
    expect(ws.sendSessionCommand).toHaveBeenLastCalledWith('send', expect.objectContaining({
      text: '现有前缀 追加指令',
    }));
  });

  it('restores dictated text and activates editable focus on voiceHold local send rejection and P2P combo cancel/reject', async () => {
    getUserPrefMock.mockImplementation(async (key: string) => {
      if (key === 'p2p_session_config:deck_combo_voice') {
        return JSON.stringify({
          sessions: {
            deck_sub_worker: { enabled: true, mode: 'audit' },
          },
          rounds: 2,
        });
      }
      return null;
    });
    const ws = {
      connected: true,
      send: vi.fn(),
      sendSessionCommand: vi.fn(),
      onMessage: vi.fn(() => () => {}),
      onDaemonCapabilitySnapshot: vi.fn(() => () => {}),
      getDaemonCapabilitySnapshot: vi.fn(() => null),
      isDaemonCapabilityStale: vi.fn(() => false),
    } as any;
    const onSend = vi.fn();

    // 1. Synchronous local send rejection (no HTTP serverId fallback) preserves text, draft, and focus
    const localRejectView = render(
      <SessionControls
        ws={ws}
        activeSession={{ ...makeSession(), name: 'deck_local_reject_voice' }}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        onSend={onSend}
      />,
    );
    const localInput = document.querySelector('.controls-input') as HTMLDivElement;
    ws.sendSessionCommand.mockImplementationOnce(() => {
      throw new Error('local socket error');
    });
    dispatchPointer(localInput, 'pointerdown', 180, 500, 1);
    await vi.advanceTimersByTimeAsync(350);
    voiceMock.listeningHandler?.(true);
    voiceMock.partialHandler?.('本地发送失败语音');
    dispatchPointer(localInput, 'pointerup', 180, 500, 1);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(300);

    expect(onSend).toHaveBeenCalledWith(
      'deck_local_reject_voice',
      '本地发送失败语音',
      expect.objectContaining({ localFailure: 'local socket error' }),
    );
    expect(localInput.textContent).toBe('本地发送失败语音');
    expect(sessionStorage.getItem('rcc_draft_session:deck_local_reject_voice')).toBe('本地发送失败语音');
    expect(localInput.getAttribute('contenteditable')).toBe('true');
    expect(document.activeElement).toBe(localInput);
    localRejectView.unmount();
    document.body.innerHTML = '';

    // 2. P2P combo confirmation cancel & upload-rejection during confirm
    const { container } = render(
      <SessionControls
        ws={ws}
        activeSession={{ ...makeSession(), name: 'deck_combo_voice' }}
        quickData={makeQuickData()}
        sessions={[{
          name: 'deck_sub_worker',
          project: 'main',
          role: 'w1',
          label: 'W1',
          agentType: 'codex-sdk',
          state: 'idle',
          runtimeType: 'transport',
          projectDir: '/tmp/project',
        } as any]}
        subSessions={[]}
        serverId="srv-1"
        onSend={onSend}
      />,
    );
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);

    const input = container.querySelector('.controls-input') as HTMLDivElement;

    // Open @ picker and pick combo mode, then blur back to voice-ready state
    input.textContent = '@';
    fireEvent.input(input);
    const selectComboBtn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent === 'mock-select-all-combo');
    expect(selectComboBtn).toBeTruthy();
    fireEvent.click(selectComboBtn!);
    fireEvent.blur(input);
    await vi.advanceTimersByTimeAsync(0);
    expect(input.getAttribute('contenteditable')).toBe('false');

    // Speak during hold -> release -> P2P combo confirmation modal opens ('pending')
    dispatchPointer(input, 'pointerdown', 180, 500, 2);
    await vi.advanceTimersByTimeAsync(350);
    voiceMock.listeningHandler?.(true);
    voiceMock.partialHandler?.('团队语音任务');
    dispatchPointer(input, 'pointerup', 180, 500, 2);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(300);

    expect(document.body.textContent).toContain('p2p.combo_send_confirm_title');
    expect(ws.sendSessionCommand).toHaveBeenCalledTimes(1); // only the prior failing call that threw

    // Cancel combo confirmation -> restores dictated text, draft, contenteditable="true", and active focus
    const cancelBtn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent === 'common.cancel');
    expect(cancelBtn).toBeTruthy();
    fireEvent.click(cancelBtn!);

    expect(document.body.textContent).not.toContain('p2p.combo_send_confirm_title');
    expect(input.textContent).toBe('@@all(audit>review>plan) 团队语音任务');
    expect(sessionStorage.getItem('rcc_draft_session:deck_combo_voice')).toBe('@@all(audit>review>plan) 团队语音任务');
    expect(input.getAttribute('contenteditable')).toBe('true');
    expect(document.activeElement).toBe(input);

    // A transfer that starts after the combo dialog opens also blocks confirmation.
    input.textContent = '@';
    fireEvent.input(input);
    const selectComboAgain = Array.from(document.querySelectorAll('button')).find((b) => b.textContent === 'mock-select-all-combo');
    expect(selectComboAgain).toBeTruthy();
    fireEvent.click(selectComboAgain!);
    input.blur();
    fireEvent.blur(input);
    await vi.advanceTimersByTimeAsync(0);

    dispatchPointer(input, 'pointerdown', 180, 500, 3);
    await vi.advanceTimersByTimeAsync(350);
    voiceMock.listeningHandler?.(true);
    voiceMock.partialHandler?.('确认失败语音');
    dispatchPointer(input, 'pointerup', 180, 500, 3);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(300);

    expect(document.body.textContent).toContain('p2p.combo_send_confirm_title');
    let resolveUpload!: (value: { attachment: { daemonPath: string } }) => void;
    uploadFileMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolveUpload = resolve;
    }));
    fireEvent.paste(input, {
      clipboardData: {
        files: [new File(['combo'], 'combo.txt', { type: 'text/plain' })],
        getData: () => '',
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    const confirmSendBtn = Array.from(document.querySelectorAll('.dialog button')).find((b) => b.textContent === 'common.send');
    expect(confirmSendBtn).toBeTruthy();
    fireEvent.click(confirmSendBtn!);

    expect(ws.sendSessionCommand).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('upload.uploading');
    expect(input.textContent).toBe('@@all(audit>review>plan) 确认失败语音');
    expect(sessionStorage.getItem('rcc_draft_session:deck_combo_voice')).toBe('@@all(audit>review>plan) 确认失败语音');
    expect(input.getAttribute('contenteditable')).toBe('true');
    expect(document.activeElement).toBe(input);

    resolveUpload({ attachment: { daemonPath: '/tmp/combo.txt' } });
    await Promise.resolve();
    await Promise.resolve();
    getUserPrefMock.mockResolvedValue(null);
  });

  it('computes --voice-hud-bottom-clearance from .controls-composer top edge, handles jsdom zero rects cleanly, and updates dynamically during hold', async () => {
    // 1. Direct helper boundary checks: null element, invalid viewport, jsdom zero rect, below-viewport rect, and cssZoom scaling
    expect(computeVoiceHoldBottomClearancePx(null, 844)).toBeNull();
    const dummy = document.createElement('div');
    expect(computeVoiceHoldBottomClearancePx(dummy, 844)).toBeNull();
    dummy.getBoundingClientRect = () => ({ top: 750, bottom: 800, left: 0, right: 390, width: 390, height: 50, x: 0, y: 750, toJSON: () => ({}) });
    expect(computeVoiceHoldBottomClearancePx(dummy, 0)).toBeNull();
    expect(computeVoiceHoldBottomClearancePx(dummy, Number.NaN)).toBeNull();
    expect(computeVoiceHoldBottomClearancePx(dummy, 700)).toBeNull();
    expect(computeVoiceHoldBottomClearancePx(dummy, 844)).toBe(94 + VOICE_HOLD_COMPOSER_CLEARANCE_GAP_PX);
    expect(computeVoiceHoldBottomClearancePx(dummy, 844, 1.25)).toBe(Math.round(94 / 1.25 + VOICE_HOLD_COMPOSER_CLEARANCE_GAP_PX));

    const origInnerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight');
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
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

      const input = document.querySelector('.controls-input') as HTMLElement;
      const composer = document.querySelector('.controls-composer') as HTMLElement;

      // jsdom default all-zero rect -> relies on CSS fallback, no NaN/negative inline clearance
      dispatchPointer(input, 'pointerdown', 180, 760, 1);
      await vi.advanceTimersByTimeAsync(350);
      const hudZero = document.querySelector('.voice-hold-hud') as HTMLElement;
      expect(hudZero).not.toBeNull();
      expect(hudZero.style.getPropertyValue('--voice-hud-bottom-clearance')).toBe('');

      dispatchPointer(input, 'pointermove', 60, 760, 1);
      await vi.advanceTimersByTimeAsync(0);
      dispatchPointer(input, 'pointerup', 60, 760, 1);
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('.voice-hold-hud')).toBeNull();

      // Single-line composer geometry -> clearance sets HUD strictly above composer.top
      let composerTop = 754;
      composer.getBoundingClientRect = () => ({
        top: composerTop,
        bottom: 810,
        left: 8,
        right: 382,
        width: 374,
        height: 56,
        x: 8,
        y: composerTop,
        toJSON: () => ({}),
      });

      dispatchPointer(input, 'pointerdown', 180, 770, 2);
      await vi.advanceTimersByTimeAsync(350);
      const hudSingle = document.querySelector('.voice-hold-hud') as HTMLElement;
      expect(hudSingle.style.getPropertyValue('--voice-hud-bottom-clearance')).toBe(
        `${844 - 754 + VOICE_HOLD_COMPOSER_CLEARANCE_GAP_PX}px`,
      );

      // Simulate multiline composer resize during active hold -> clearance increases dynamically
      composerTop = 640;
      window.dispatchEvent(new Event('resize'));
      await vi.advanceTimersByTimeAsync(0);
      expect(hudSingle.style.getPropertyValue('--voice-hud-bottom-clearance')).toBe(
        `${844 - 640 + VOICE_HOLD_COMPOSER_CLEARANCE_GAP_PX}px`,
      );

      dispatchPointer(input, 'pointermove', 60, 770, 2);
      await vi.advanceTimersByTimeAsync(0);
      dispatchPointer(input, 'pointerup', 60, 770, 2);
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('.voice-hold-hud')).toBeNull();
    } finally {
      if (origInnerHeight) Object.defineProperty(window, 'innerHeight', origInnerHeight);
      else delete (window as { innerHeight?: number }).innerHeight;
    }
  });

  it('eliminates redundant SessionControls re-renders on mobile pointerdown pending and desktop focus/blur while preserving pending class, contextmenu guard, and target bubble', async () => {
    const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    const dbg: {
      enabled: boolean;
      renders?: Record<string, Record<string, number>>;
    } = { enabled: true };
    (window as any).__imcodesRenderDebug = dbg;
    try {
      // 1. Mobile short tap: zero SessionControls re-renders on pointerdown while pending class + contextmenu lock apply synchronously
      const mobileRender = render(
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
      const composer = document.querySelector('.controls-composer') as HTMLElement;
      const rendersBeforeTap = dbg.renders?.['SessionControls:main']?.other ?? 0;
      expect(rendersBeforeTap).toBeGreaterThan(0);
      expect(voiceMock.prewarm).toHaveBeenCalledTimes(1);
      voiceMock.prewarm.mockClear();

      expect(dispatchPointer(input, 'pointerdown', 180, 500, 1)).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(dbg.renders?.['SessionControls:main']?.other ?? 0).toBe(rendersBeforeTap);
      expect(voiceMock.prewarm).not.toHaveBeenCalled();
      expect(composer.classList.contains('controls-composer-voice-pending')).toBe(true);
      const ctxEvt = new Event('contextmenu', { bubbles: true, cancelable: true });
      expect(input.dispatchEvent(ctxEvt)).toBe(false);

      await vi.advanceTimersByTimeAsync(40);
      dispatchPointer(input, 'pointerup', 180, 500, 1);
      expect(document.activeElement).toBe(input);
      expect(input.getAttribute('contenteditable')).toBe('true');
      expect(composer.classList.contains('controls-composer-voice-pending')).toBe(false);
      mobileRender.unmount();

      // 2. Desktop focus/blur: zero SessionControls re-renders while .controls-target-bubble still mounts/unmounts accurately
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
      dbg.renders = {};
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
      const desktopInput = document.querySelector('.controls-input') as HTMLElement;
      const desktopRendersBefore = dbg.renders?.['SessionControls:main']?.other ?? 0;
      expect(desktopRendersBefore).toBeGreaterThan(0);

      desktopInput.focus();
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('.controls-target-bubble')).toBeTruthy();
      expect(dbg.renders?.['SessionControls:main']?.other ?? 0).toBe(desktopRendersBefore);

      desktopInput.blur();
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('.controls-target-bubble')).toBeNull();
      expect(dbg.renders?.['SessionControls:main']?.other ?? 0).toBe(desktopRendersBefore);
    } finally {
      delete (window as any).__imcodesRenderDebug;
    }
  });

  it('positions .voice-hold-hud-card and .voice-hold-hud-zones strictly above single-line & multiline .controls-composer with non-zero safe-area and compressed @container heights in chromium', { timeout: 60_000 }, async () => {
    vi.useRealTimers();
    const require = createRequire(import.meta.url);
    const browserType = (require('playwright') as typeof import('playwright')).chromium;
    if (!existsSync(browserType.executablePath())) {
      return;
    }
    const stylesPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/styles.css');
    const css = readFileSync(stylesPath, 'utf8');
    const barsHtml = Array.from({ length: 28 }, () => '<span class="voice-hold-hud-bar" style="height: 16px; opacity: 0.8"></span>').join('');
    const browser = await browserType.launch({ headless: true });
    try {
      const scenarios = [
        { name: 'iphone-single-line', width: 390, height: 844, sat: 47, sab: 34, composerHeight: 46, bottomOffset: 44, minSideOffsetY: 20 },
        { name: 'iphone-multiline', width: 390, height: 844, sat: 47, sab: 34, composerHeight: 148, bottomOffset: 44, minSideOffsetY: 20 },
        { name: 'landscape-420-container', width: 844, height: 390, sat: 0, sab: 21, composerHeight: 44, bottomOffset: 24, minSideOffsetY: 10 },
        { name: 'compressed-300-container', width: 390, height: 280, sat: 0, sab: 0, composerHeight: 42, bottomOffset: 8, minSideOffsetY: 4 },
      ];

      for (const sc of scenarios) {
        const context = await browser.newContext({ viewport: { width: sc.width, height: sc.height }, hasTouch: true });
        const page = await context.newPage();
        try {
          await page.setContent(`<!doctype html><html style="--sat:${sc.sat}px;--sab:${sc.sab}px;--vvh:${sc.height}px;"><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body>
            <div class="controls-wrapper" style="position:fixed;bottom:0;left:0;right:0;z-index:13;padding-bottom:${sc.bottomOffset}px;">
              <div class="controls">
                <div class="controls-composer controls-composer-voice-ready controls-composer-voice-holding" style="height:${sc.composerHeight}px;">
                  <div class="controls-input" contenteditable="false" style="min-height:${sc.composerHeight}px;height:${sc.composerHeight}px;"></div>
                </div>
              </div>
            </div>
            <div class="voice-hold-hud voice-hold-hud-zone-send">
              <div class="voice-hold-hud-atmosphere">
                <div class="voice-hold-hud-aurora"></div>
                <div class="voice-hold-hud-aurora-core"></div>
              </div>
              <div class="voice-hold-hud-transcript-stage">
                <div class="voice-hold-hud-transcript">实时语音转写内容测试</div>
              </div>
              <div class="voice-hold-hud-card">
                <div class="voice-hold-hud-header">
                  <span class="voice-hold-hud-recognizing is-recognizing">
                    <span class="voice-status-dot voice-status-dot-active voice-status-dot-recognizing"></span>
                    <span>Listening</span>
                  </span>
                  <span class="voice-hold-hud-service">K · Qwen3-ASR 1.7B</span>
                </div>
                <div class="voice-hold-hud-active-hint is-send">松开发送</div>
                <div class="voice-hold-hud-waveform">${barsHtml}</div>
                <div class="voice-hold-hud-zones">
                  <div class="voice-hold-zone voice-hold-zone-cancel" data-zone-target="cancel"><span class="voice-hold-zone-label">左滑取消</span></div>
                  <div class="voice-hold-zone voice-hold-zone-send is-active" data-zone-target="send"><span class="voice-hold-zone-label">松开发送</span></div>
                  <div class="voice-hold-zone voice-hold-zone-edit" data-zone-target="edit"><span class="voice-hold-zone-label">右滑编辑</span></div>
                </div>
              </div>
            </div>
          </body></html>`);

          const metrics = await page.evaluate((gapPx) => {
            const composer = document.querySelector('.controls-composer') as HTMLElement;
            const input = document.querySelector('.controls-input') as HTMLElement;
            const hud = document.querySelector('.voice-hold-hud') as HTMLElement;
            const composerRect = composer.getBoundingClientRect();
            const hudRect = hud.getBoundingClientRect();
            const clearance = Math.round(hudRect.bottom - composerRect.top + gapPx);
            hud.style.setProperty('--voice-hud-bottom-clearance', `${clearance}px`);

            const cardEl = document.querySelector('.voice-hold-hud-card') as HTMLElement;
            const card = cardEl.getBoundingClientRect();
            const zones = document.querySelector('.voice-hold-hud-zones')!.getBoundingClientRect();
            const activeHint = document.querySelector('.voice-hold-hud-active-hint')!.getBoundingClientRect();
            const waveform = document.querySelector('.voice-hold-hud-waveform')!.getBoundingClientRect();
            const cancelEl = document.querySelector('.voice-hold-zone-cancel') as HTMLElement;
            const sendEl = document.querySelector('.voice-hold-zone-send') as HTMLElement;
            const editEl = document.querySelector('.voice-hold-zone-edit') as HTMLElement;
            const cancel = cancelEl.getBoundingClientRect();
            const send = sendEl.getBoundingClientRect();
            const edit = editEl.getBoundingClientRect();
            const cancelLabel = cancelEl.querySelector('.voice-hold-zone-label') as HTMLElement;
            const editLabel = editEl.querySelector('.voice-hold-zone-label') as HTMLElement;
            const stageEl = document.querySelector('.voice-hold-hud-transcript-stage')!;
            const stage = stageEl.getBoundingClientRect();
            const transcriptEl = document.querySelector('.voice-hold-hud-transcript')!;
            const transcript = transcriptEl.getBoundingClientRect();
            const inputRect = input.getBoundingClientRect();
            const dropDelta = Math.round((inputRect.top + inputRect.height / 2) - (transcript.top + transcript.height / 2));

            cancelEl.classList.add('is-active');
            editEl.classList.add('is-active');
            const cancelActiveTransform = getComputedStyle(cancelEl).transform;
            const editActiveTransform = getComputedStyle(editEl).transform;
            const cancelActiveTop = cancelEl.getBoundingClientRect().top;
            cancelEl.classList.remove('is-active');
            editEl.classList.remove('is-active');

            return {
              clearance,
              innerHeight: window.innerHeight,
              composerTop: composerRect.top,
              zonesBottom: zones.bottom,
              activeHintBottom: activeHint.bottom,
              waveformTop: waveform.top,
              waveformBottom: waveform.bottom,
              cardTop: card.top,
              cardBottom: card.bottom,
              cardScrollHeight: cardEl.scrollHeight,
              cardClientHeight: cardEl.clientHeight,
              cancelTop: cancel.top,
              cancelBottom: cancel.bottom,
              cancelRight: cancel.right,
              sendTop: send.top,
              sendBottom: send.bottom,
              sendLeft: send.left,
              sendRight: send.right,
              editTop: edit.top,
              editBottom: edit.bottom,
              editLeft: edit.left,
              cancelActiveTransform,
              editActiveTransform,
              cancelActiveTop,
              cancelLabelPointerEvents: getComputedStyle(cancelLabel).pointerEvents,
              editLabelPointerEvents: getComputedStyle(editLabel).pointerEvents,
              stageHeight: stage.height,
              transcriptTop: transcript.top,
              transcriptBottom: transcript.bottom,
              transcriptHeight: transcript.height,
              transcriptScrollHeight: transcriptEl.scrollHeight,
              transcriptClientHeight: transcriptEl.clientHeight,
              dropDelta,
              hudPointerEvents: getComputedStyle(hud).pointerEvents,
            };
          }, VOICE_HOLD_COMPOSER_CLEARANCE_GAP_PX);

          expect(metrics.clearance, `${sc.name} clearance`).toBeGreaterThan(0);
          expect(metrics.zonesBottom, `${sc.name} zones above composer`).toBeLessThanOrEqual(metrics.composerTop - 8);
          expect(metrics.sendBottom, `${sc.name} send zone above composer`).toBeLessThanOrEqual(metrics.composerTop - 8);
          expect(metrics.activeHintBottom, `${sc.name} active hint above waveform`).toBeLessThanOrEqual(metrics.waveformTop + 1);
          expect(metrics.waveformBottom, `${sc.name} waveform above send zone`).toBeLessThanOrEqual(metrics.sendTop + 1);
          expect(metrics.cancelTop - metrics.sendTop, `${sc.name} cancel shifted downward`).toBeGreaterThanOrEqual(sc.minSideOffsetY);
          expect(metrics.editTop - metrics.sendTop, `${sc.name} edit shifted downward`).toBeGreaterThanOrEqual(sc.minSideOffsetY);
          expect(Math.abs(metrics.cancelTop - metrics.editTop), `${sc.name} side zones horizontally aligned`).toBeLessThanOrEqual(1);
          expect(metrics.cancelRight, `${sc.name} cancel stays left of send`).toBeLessThanOrEqual(metrics.sendLeft + 1);
          expect(metrics.editLeft, `${sc.name} edit stays right of send`).toBeGreaterThanOrEqual(metrics.sendRight - 1);
          expect(metrics.cancelBottom, `${sc.name} cancel inside safe viewport`).toBeLessThanOrEqual(metrics.innerHeight - sc.sab);
          expect(metrics.editBottom, `${sc.name} edit inside safe viewport`).toBeLessThanOrEqual(metrics.innerHeight - sc.sab);
          expect(metrics.cardScrollHeight, `${sc.name} card unclipped`).toBeLessThanOrEqual(metrics.cardClientHeight + 1);
          expect(metrics.cancelActiveTransform, `${sc.name} cancel active scale preserved`).not.toBe('none');
          expect(metrics.editActiveTransform, `${sc.name} edit active scale preserved`).not.toBe('none');
          expect(metrics.cancelActiveTop - metrics.sendTop, `${sc.name} cancel stays shifted when active`).toBeGreaterThanOrEqual(sc.minSideOffsetY - 2);
          expect(metrics.cancelLabelPointerEvents).toBe('none');
          expect(metrics.editLabelPointerEvents).toBe('none');
          expect(metrics.cardBottom, `${sc.name} card bottom >= zonesBottom`).toBeGreaterThanOrEqual(metrics.zonesBottom);
          expect(metrics.stageHeight, `${sc.name} stage height`).toBeGreaterThanOrEqual(40);
          expect(metrics.transcriptBottom, `${sc.name} transcript above card`).toBeLessThanOrEqual(metrics.cardTop + 1);
          expect(metrics.transcriptHeight, `${sc.name} transcript visible`).toBeGreaterThanOrEqual(24);
          expect(metrics.transcriptClientHeight, `${sc.name} transcript unclipped`).toBeGreaterThanOrEqual(metrics.transcriptScrollHeight);
          expect(metrics.dropDelta, `${sc.name} drop-y delta positive`).toBeGreaterThan(24);
          expect(metrics.hudPointerEvents).toBe('none');
        } finally {
          await context.close();
        }
      }
    } finally {
      await browser.close();
    }
  });

  it('displays active speech service inside VoiceHoldHud from starting through draining and updates live on fallback', async () => {
    const longProviderName = 'SuperLongSharedDesktopNicknameFor360PhoneScreen · Qwen3-ASR 1.7B';
    let releaseStart!: (ok: boolean) => void;
    voiceMock.startListening.mockImplementationOnce((
      onResult: (partial: string) => void,
      onListeningChange?: (listening: boolean) => void,
      onError?: (error: string) => void,
    ) => {
      voiceMock.partialHandler = onResult;
      voiceMock.listeningHandler = onListeningChange ?? null;
      voiceMock.errorHandler = onError ?? null;
      voiceMock.setActiveService({ kind: 'remote_desktop', label: longProviderName });
      return new Promise<boolean>((resolve) => {
        releaseStart = (ok) => {
          onListeningChange?.(ok);
          resolve(ok);
        };
      });
    });

    let releaseStop!: () => void;
    voiceMock.stopListening.mockImplementationOnce(() => new Promise<void>((resolve) => {
      releaseStop = () => {
        voiceMock.setActiveService(null);
        resolve();
      };
    }));

    const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    const { container } = render(
      <SessionControls
        ws={ws}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        onSend={vi.fn()}
      />,
    );

    const input = container.querySelector('.controls-input') as HTMLElement;
    dispatchPointer(input, 'pointerdown', 180);
    await vi.advanceTimersByTimeAsync(350);

    // Phase: starting — badge already visible with long remote provider name
    const hud = document.querySelector('.voice-hold-hud') as HTMLElement;
    expect(hud.getAttribute('data-phase')).toBe('starting');
    const badge = document.querySelector('[data-testid="voice-hold-service-badge"]') as HTMLElement;
    expect(badge).not.toBeNull();
    expect(badge.textContent).toBe(longProviderName);
    expect(badge.getAttribute('title')).toBe(longProviderName);

    // Phase: recording + live fallback from remote to local builtin
    releaseStart(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(hud.getAttribute('data-phase')).toBe('recording');
    voiceMock.setActiveService({ kind: 'local_builtin', isFallback: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('[data-testid="voice-hold-service-badge"]')?.textContent)
      .toBe('voice.engine_builtin (voice.service_fallback_tag)');

    // Phase: draining — badge stays latched even while VoiceInput clears activeService during stop drain
    voiceMock.partialHandler?.('测试语音');
    dispatchPointer(input, 'pointerup', 180);
    await vi.advanceTimersByTimeAsync(0);
    expect(hud.getAttribute('data-phase')).toBe('draining');
    expect(document.querySelector('[data-testid="voice-hold-service-badge"]')?.textContent)
      .toBe('voice.engine_builtin (voice.service_fallback_tag)');

    releaseStop();
    await vi.advanceTimersByTimeAsync(350);
    expect(document.querySelector('.voice-hold-hud')).toBeNull();
  });

  it('stacks the service badge on its own dedicated line, keeps ambient wave across zero frames, and preserves live bar transforms across re-renders', async () => {
    const css = readFileSync(resolve(__dirname, '../../src/styles.css'), 'utf8');
    const holdHeaderRule = css.match(/\.voice-hold-hud-header\s*\{[^}]*\}/)?.[0] ?? '';
    expect(holdHeaderRule).toMatch(/flex-direction:\s*column/);
    expect(css).toMatch(/\.voice-waveform-bg\.is-ambient-wave\s+\.voice-waveform-bar/);

    voiceMock.setActiveService({ kind: 'local_builtin' });
    const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    const { container } = render(
      <SessionControls
        ws={ws}
        activeSession={makeSession()}
        quickData={makeQuickData()}
        sessions={[]}
        subSessions={[]}
        onSend={vi.fn()}
      />,
    );

    const input = container.querySelector('.controls-input') as HTMLElement;
    dispatchPointer(input, 'pointerdown', 180);
    await vi.advanceTimersByTimeAsync(350);
    voiceMock.listeningHandler?.(true);
    await vi.advanceTimersByTimeAsync(0);

    const hud = document.querySelector('.voice-hold-hud') as HTMLElement;
    const badge = hud.querySelector('[data-testid="voice-hold-service-badge"]') as HTMLElement;
    expect(badge).not.toBeNull();
    expect(badge.closest('.voice-hold-hud-recognizing')).toBeNull();
    expect(badge.closest('.voice-hold-hud-header')).not.toBeNull();

    // Zero / noise-floor frames keep .is-ambient-wave alive.
    voiceMock.levelHandler?.(0);
    voiceMock.levelHandler?.(0.002);
    await vi.advanceTimersByTimeAsync(0);
    expect(hud.querySelector('.voice-hold-hud-waveform.is-ambient-wave')).not.toBeNull();

    // Quiet mobile RMS (0.02) disables ambient wave, scales center bars visibly, and survives Preact re-renders.
    voiceMock.levelHandler?.(0.02);
    await vi.advanceTimersByTimeAsync(0);
    expect(hud.querySelector('.voice-hold-hud-waveform.is-ambient-wave')).toBeNull();
    const bars = Array.from(hud.querySelectorAll('.voice-hold-hud-bar')) as HTMLElement[];
    const midBarTransform = bars[14]!.style.transform;
    const midMatch = /scaleY\(([^)]+)\)/.exec(midBarTransform);
    expect(midMatch ? parseFloat(midMatch[1]!) * 27 : 0).toBeGreaterThan(7);

    // Re-render HUD with partial text -> bars stay scaled instead of being overwritten by JSX inline style.
    voiceMock.partialHandler?.('正在说话');
    await vi.advanceTimersByTimeAsync(0);
    expect(bars[14]!.style.transform).toBe(midBarTransform);

    dispatchPointer(input, 'pointerup', 180);
    await vi.advanceTimersByTimeAsync(350);
  });

  it('surfaces allowlisted fallback reason on VoiceHoldHud only when active service isFallback, strips URLs/tickets from text and title, and clears on notice reset', async () => {
    const { resetRemoteVoiceClientForTesting } = await import('../../src/remote-voice-client.js');
    try {
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'dev-mac-1',
        providers: [],
        fallbackNotice: 'OverconstrainedError: https://example.invalid/?ticket=TEST_ONLY',
      });
      voiceMock.setActiveService({ kind: 'local_builtin', isFallback: true });
      const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
      const { container } = render(
        <SessionControls
          ws={ws}
          activeSession={makeSession()}
          quickData={makeQuickData()}
          sessions={[]}
          subSessions={[]}
          onSend={vi.fn()}
        />,
      );

      const input = container.querySelector('.controls-input') as HTMLElement;
      dispatchPointer(input, 'pointerdown', 180);
      await vi.advanceTimersByTimeAsync(350);
      voiceMock.listeningHandler?.(true);
      await vi.advanceTimersByTimeAsync(0);

      expect(document.querySelector('[data-testid="voice-hold-service-badge"]')?.textContent).toBe(
        'voice.engine_builtin (voice.service_fallback_tag)',
      );
      const reasonEl = document.querySelector('[data-testid="voice-hold-fallback-reason"]') as HTMLElement;
      expect(reasonEl).not.toBeNull();
      expect(reasonEl.textContent).toBe('OverconstrainedError');
      expect(reasonEl.getAttribute('title')).toBe('OverconstrainedError');
      expect(reasonEl.textContent).not.toContain('TEST_ONLY');
      expect(reasonEl.getAttribute('title')).not.toContain('example.invalid');

      // Clearing fallbackNotice dynamically removes the fallback reason badge.
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'dev-mac-1',
        providers: [],
        fallbackNotice: null,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('[data-testid="voice-hold-fallback-reason"]')).toBeNull();

      // Re-setting notice works, and healthy non-fallback service must NOT display the fallback reason badge.
      resetRemoteVoiceClientForTesting({
        primaryDeviceId: 'dev-mac-1',
        providers: [],
        fallbackNotice: 'provider_offline',
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('[data-testid="voice-hold-fallback-reason"]')?.textContent).toBe('provider_offline');

      voiceMock.setActiveService({ kind: 'remote_desktop', label: 'M3', isFallback: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('[data-testid="voice-hold-fallback-reason"]')).toBeNull();

      dispatchPointer(input, 'pointerup', 180);
      await vi.advanceTimersByTimeAsync(350);
    } finally {
      resetRemoteVoiceClientForTesting();
    }
  });

  it('triggers distinct tactile haptics for hold, zone boundary slides, send, edit, and cancel without jitter', async () => {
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

    // 1. Hold + slide left (cancel) + slide center (send) + slide right (edit) + release in edit
    const view1 = renderControls();
    let input = document.querySelector('.controls-input') as HTMLElement;
    dispatchPointer(input, 'pointerdown', 180, 500, 1);
    await vi.advanceTimersByTimeAsync(350);
    voiceMock.listeningHandler?.(true);
    voiceMock.partialHandler?.('edit me');
    await vi.advanceTimersByTimeAsync(0);

    dispatchPointer(input, 'pointermove', 90, 500, 1);
    dispatchPointer(input, 'pointermove', 85, 500, 1); // same zone: no extra haptic
    dispatchPointer(input, 'pointermove', 180, 500, 1);
    dispatchPointer(input, 'pointermove', 280, 500, 1);
    dispatchPointer(input, 'pointerup', 280, 500, 1);
    await vi.advanceTimersByTimeAsync(50);

    expect(vibrate.mock.calls.map(([ms]) => ms)).toEqual([20, 12, 12, 12, 12]);
    view1.unmount();

    // 2. Hold + record + release in center -> success haptic (18ms)
    vibrate.mockClear();
    const view2 = renderControls();
    input = document.querySelector('.controls-input') as HTMLElement;
    dispatchPointer(input, 'pointerdown', 180, 500, 2);
    await vi.advanceTimersByTimeAsync(350);
    voiceMock.listeningHandler?.(true);
    voiceMock.partialHandler?.('hello send');
    await vi.advanceTimersByTimeAsync(0);
    dispatchPointer(input, 'pointerup', 180, 500, 2);
    await vi.advanceTimersByTimeAsync(350);

    expect(vibrate.mock.calls.map(([ms]) => ms)).toEqual([20, 18]);
    view2.unmount();

    // 3. Hold + record + slide left + release in cancel -> warning haptic (15ms)
    vibrate.mockClear();
    const view3 = renderControls();
    input = document.querySelector('.controls-input') as HTMLElement;
    dispatchPointer(input, 'pointerdown', 180, 500, 3);
    await vi.advanceTimersByTimeAsync(350);
    voiceMock.listeningHandler?.(true);
    voiceMock.partialHandler?.('abort me');
    await vi.advanceTimersByTimeAsync(0);
    dispatchPointer(input, 'pointermove', 90, 500, 3);
    dispatchPointer(input, 'pointerup', 90, 500, 3);
    await vi.advanceTimersByTimeAsync(50);

    expect(vibrate.mock.calls.map(([ms]) => ms)).toEqual([20, 12, 15]);
    view3.unmount();
  });

  it('places caret at tapped mid-text position on initial unfocused mobile tap under 125% UI zoom (both VoiceInput unavailable and available short tap) while keeping long-press hold and empty-draft paths intact', async () => {
    const zoom = 1.25;
    applyUiScale(125);
    const origInnerWidth = window.innerWidth;
    const origRootGetRect = document.documentElement.getBoundingClientRect;
    const origCreateRange = document.createRange.bind(document);
    try {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      document.documentElement.getBoundingClientRect = () => ({
        left: 0, top: 0, right: 312, bottom: 600, width: 312, height: 600, x: 0, y: 0, toJSON: () => ({}),
      } as DOMRect);

      const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
      const draft = 'hello world middle text';

      const installInputGeometry = (input: HTMLElement) => {
        const tn = input.firstChild as Text;
        input.getBoundingClientRect = () => ({
          left: 10, top: 490, right: 290, bottom: 530, width: 280, height: 40, x: 10, y: 490, toJSON: () => ({}),
        } as DOMRect);
        return vi.spyOn(document, 'createRange').mockImplementation(() => {
          const r = origCreateRange();
          r.getClientRects = (() => {
            if (r.startContainer === tn && r.endContainer === tn) {
              if (r.startOffset === 0 && r.endOffset === draft.length) {
                return [{ left: 20, top: 500, right: 20 + draft.length * 10, bottom: 520, width: draft.length * 10, height: 20, x: 20, y: 500, toJSON: () => ({}) }] as unknown as DOMRectList;
              }
              if (r.endOffset > r.startOffset) {
                const l = 20 + r.startOffset * 10;
                return [{ left: l, top: 500, right: l + 10, bottom: 520, width: 10, height: 20, x: l, y: 500, toJSON: () => ({}) }] as unknown as DOMRectList;
              }
            }
            return [] as unknown as DOMRectList;
          }) as unknown as () => DOMRectList;
          return r;
        });
      };

      const dispatchPrimary = (el: EventTarget, type: string, clientX: number, clientY: number, pointerId: number) => {
        const ev = new Event(type, { bubbles: true, cancelable: true }) as PointerEvent;
        Object.assign(ev, { clientX, clientY, pointerId, button: 0, pointerType: 'touch', isPrimary: true, buttons: type === 'pointerup' ? 0 : 1 });
        return fireEvent(el, ev);
      };

      // Tap coords targeting character index 6 ('w', unzoomed x=80..90 -> viewport 82*1.25, y=510*1.25)
      const tapX = 82 * zoom;
      const tapY = 510 * zoom;

      // Path A: VoiceInput unavailable -> unfocused initial mobile tap on non-empty draft lands at offset 6 (NOT end)
      voiceMock.isAvailable.mockReturnValue(false);
      const viewA = render(
        <SessionControls
          ws={ws}
          activeSession={makeSession()}
          quickData={makeQuickData()}
          sessions={[]}
          subSessions={[]}
          serverId="srv-1"
        />,
      );
      const inputA = document.querySelector('.controls-input') as HTMLElement;
      inputA.textContent = draft;
      const textA = inputA.firstChild as Text;
      const spyA = installInputGeometry(inputA);

      dispatchPrimary(inputA, 'pointerdown', tapX, tapY, 71);
      dispatchPrimary(inputA, 'pointerup', tapX, tapY, 71);
      inputA.focus();
      fireEvent.focus(inputA);
      fireEvent.click(inputA, { clientX: tapX, clientY: tapY, detail: 1 });
      await vi.advanceTimersByTimeAsync(0);

      expect(document.activeElement).toBe(inputA);
      expect(inputA.getAttribute('contenteditable')).toBe('true');
      expect(window.getSelection()?.focusNode).toBe(textA);
      expect(window.getSelection()?.focusOffset).toBe(6);

      spyA.mockRestore();
      viewA.unmount();

      // Path B: VoiceInput available -> short touch tap fallbackToComposerClick on unfocused non-empty draft lands at offset 6 (NOT end)
      voiceMock.isAvailable.mockReturnValue(true);
      voiceMock.startListening.mockResolvedValue(true);
      const viewB = render(
        <SessionControls
          ws={ws}
          activeSession={makeSession()}
          quickData={makeQuickData()}
          sessions={[]}
          subSessions={[]}
          serverId="srv-1"
        />,
      );
      const inputB = document.querySelector('.controls-input') as HTMLElement;
      inputB.textContent = draft;
      const textB = inputB.firstChild as Text;
      const spyB = installInputGeometry(inputB);

      dispatchPrimary(inputB, 'pointerdown', tapX, tapY, 72);
      await vi.advanceTimersByTimeAsync(50);
      dispatchPrimary(inputB, 'pointerup', tapX, tapY, 72);
      await vi.advanceTimersByTimeAsync(0);

      expect(document.activeElement).toBe(inputB);
      expect(inputB.getAttribute('contenteditable')).toBe('true');
      expect(window.getSelection()?.focusNode).toBe(textB);
      expect(window.getSelection()?.focusOffset).toBe(6);

      // Compat click after pointerup must preserve caret at offset 6
      fireEvent.click(inputB, { clientX: 0, clientY: 0, detail: 0 });
      await vi.advanceTimersByTimeAsync(0);
      expect(window.getSelection()?.focusNode).toBe(textB);
      expect(window.getSelection()?.focusOffset).toBe(6);

      // Positive control: blur back to voice-ready, long press STILL enters voice hold recording
      inputB.blur();
      fireEvent.blur(inputB);
      await vi.advanceTimersByTimeAsync(100);
      expect(inputB.getAttribute('contenteditable')).toBe('false');
      dispatchPrimary(inputB, 'pointerdown', tapX, tapY, 73);
      await vi.advanceTimersByTimeAsync(350);
      expect(voiceMock.startListening).toHaveBeenCalledTimes(1);
      dispatchPrimary(inputB, 'pointerup', tapX, tapY, 73);
      await vi.advanceTimersByTimeAsync(300);

      spyB.mockRestore();
      viewB.unmount();

      // Layout-shift counterexample (mirrors app.tsx focusin toggling html.input-focused, shifting bottom composer +58px):
      // Pre-focus tap on row 2 ("second row 文字 testcase", offset 8 -> total offset line1.length + 1 + 8) MUST NOT land on row 1 after focus shifts geometry!
      const twoRowLine1 = 'first row alpha 12345';
      const twoRowLine2 = 'second row 文字 testcase';
      const twoRowDraft = `${twoRowLine1}\n${twoRowLine2}`;
      const row2TargetOffset = twoRowLine1.length + 1 + 8;

      const preRow2X = (20 + 8 * 10 + 2) * zoom;
      const preRow2Y = 406 * zoom;
      // Shift by 30px upon focus so post-focus row 1 (top=402..422) overlaps preRow2Y (406).
      const installOverlapShiftGeometry = (input: HTMLElement) => {
        const tn = input.firstChild as Text;
        const shiftPx = () => (document.activeElement === input ? 30 : 0);
        input.getBoundingClientRect = () => {
          const s = shiftPx();
          return {
            left: 10, top: 364.5 + s, right: 290, bottom: 420.5 + s, width: 280, height: 56, x: 10, y: 364.5 + s, toJSON: () => ({}),
          } as DOMRect;
        };
        return vi.spyOn(document, 'createRange').mockImplementation(() => {
          const r = origCreateRange();
          r.getClientRects = (() => {
            if (r.startContainer === tn && r.endContainer === tn) {
              const s = shiftPx();
              const row1Top = 372 + s;
              const row2Top = 396 + s;
              if (r.startOffset === 0 && r.endOffset === twoRowDraft.length) {
                return [
                  { left: 20, top: row1Top, right: 20 + twoRowLine1.length * 10, bottom: row1Top + 20, width: twoRowLine1.length * 10, height: 20, x: 20, y: row1Top, toJSON: () => ({}) },
                  { left: 20, top: row2Top, right: 20 + twoRowLine2.length * 10, bottom: row2Top + 20, width: twoRowLine2.length * 10, height: 20, x: 20, y: row2Top, toJSON: () => ({}) },
                ] as unknown as DOMRectList;
              }
              if (r.endOffset > r.startOffset) {
                const isRow2 = r.startOffset > twoRowLine1.length;
                const col = isRow2 ? r.startOffset - (twoRowLine1.length + 1) : r.startOffset;
                const l = 20 + col * 10;
                const top = isRow2 ? row2Top : row1Top;
                const w = twoRowDraft[r.startOffset] === '\n' ? 0 : 10;
                return [{ left: l, top, right: l + w, bottom: top + 20, width: w, height: 20, x: l, y: top, toJSON: () => ({}) }] as unknown as DOMRectList;
              }
            }
            return [] as unknown as DOMRectList;
          }) as unknown as () => DOMRectList;
          return r;
        });
      };

      // Counterexample Variant 1: VoiceInput available -> short tap on row 2 before focus shifts layout must land on row 2 (offset 30), NOT row 1 (offset 8)
      voiceMock.isAvailable.mockReturnValue(true);
      const viewShiftVoice = render(
        <SessionControls
          ws={ws}
          activeSession={makeSession()}
          quickData={makeQuickData()}
          sessions={[]}
          subSessions={[]}
          serverId="srv-1"
        />,
      );
      const inputShiftVoice = document.querySelector('.controls-input') as HTMLElement;
      inputShiftVoice.textContent = twoRowDraft;
      const tnShiftVoice = inputShiftVoice.firstChild as Text;
      const spyShiftVoice = installOverlapShiftGeometry(inputShiftVoice);

      dispatchPrimary(inputShiftVoice, 'pointerdown', preRow2X, preRow2Y, 74);
      await vi.advanceTimersByTimeAsync(50);
      dispatchPrimary(inputShiftVoice, 'pointerup', preRow2X, preRow2Y, 74);
      await vi.advanceTimersByTimeAsync(0);
      expect(window.getSelection()?.focusNode).toBe(tnShiftVoice);
      expect(window.getSelection()?.focusOffset).toBe(row2TargetOffset);
      spyShiftVoice.mockRestore();
      viewShiftVoice.unmount();

      // Counterexample Variant 2: VoiceInput unavailable -> native focus runs between pointerdown and click shifting layout -> caret must STILL land on row 2 (offset 30)
      voiceMock.isAvailable.mockReturnValue(false);
      const viewShiftNative = render(
        <SessionControls
          ws={ws}
          activeSession={makeSession()}
          quickData={makeQuickData()}
          sessions={[]}
          subSessions={[]}
          serverId="srv-1"
        />,
      );
      const inputShiftNative = document.querySelector('.controls-input') as HTMLElement;
      inputShiftNative.textContent = twoRowDraft;
      const tnShiftNative = inputShiftNative.firstChild as Text;
      const spyShiftNative = installOverlapShiftGeometry(inputShiftNative);

      dispatchPrimary(inputShiftNative, 'pointerdown', preRow2X, preRow2Y, 75);
      // Native focus happens before click (shifting row 1 onto preRow2Y)
      inputShiftNative.focus();
      fireEvent.focus(inputShiftNative);
      dispatchPrimary(inputShiftNative, 'pointerup', preRow2X, preRow2Y, 75);
      fireEvent.click(inputShiftNative, { clientX: preRow2X, clientY: preRow2Y, detail: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(window.getSelection()?.focusNode).toBe(tnShiftNative);
      expect(window.getSelection()?.focusOffset).toBe(row2TargetOffset);
      spyShiftNative.mockRestore();
      viewShiftNative.unmount();
    } finally {
      applyUiScale(100);
      document.documentElement.getBoundingClientRect = origRootGetRect;
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: origInnerWidth });
      vi.restoreAllMocks();
    }
  });

  it('refreshes the authorized voice cache during focused typing and primes the next hold', async () => {
    const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    render(<SessionControls ws={ws} activeSession={makeSession()} quickData={makeQuickData()}
      sessions={[]} subSessions={[]} serverId="srv-1" />);
    const input = document.querySelector('.controls-input') as HTMLElement;
    dispatchPointer(input, 'pointerdown', 180);
    await vi.advanceTimersByTimeAsync(80);
    dispatchPointer(input, 'pointerup', 180);
    expect(document.activeElement).toBe(input);
    voiceMock.prewarm.mockClear();
    await vi.advanceTimersByTimeAsync(301_000);
    expect(voiceMock.prewarm).toHaveBeenCalledWith({ requestPermission: false, forceRefresh: true });
    input.blur();
    voiceMock.needsPointerDownGesturePrime.mockReturnValue(true);
    dispatchPointer(input, 'pointerdown', 180, 500, 90);
    expect(voiceMock.primeVoiceGesture).toHaveBeenCalledTimes(1);
    dispatchPointer(input, 'pointercancel', 180, 500, 90);
  });

  it.each(['cancel', 'complete', 'dropping', 'dropping-cancel'])('primes the next pointer immediately while the previous voice drains (%s)', async (outcome) => {
    const ws = { connected: true, send: vi.fn(), sendSessionCommand: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;
    render(<SessionControls ws={ws} activeSession={makeSession()} quickData={makeQuickData()}
      sessions={[]} subSessions={[]} serverId="srv-1" />);
    const input = document.querySelector('.controls-input') as HTMLElement;
    voiceMock.needsPointerDownGesturePrime.mockReturnValue(true);
    let completeStop!: () => void;
    voiceMock.stopListening.mockReturnValueOnce(new Promise<void>((resolve) => { completeStop = resolve; }));
    dispatchPointer(input, 'pointerdown', 180);
    await vi.advanceTimersByTimeAsync(350);
    const firstResult = voiceMock.partialHandler!;
    firstResult('first');
    dispatchPointer(input, 'pointerup', 180);
    await vi.advanceTimersByTimeAsync(0);

    if (outcome.startsWith('dropping')) {
      firstResult('first final tail');
      completeStop();
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('.voice-hold-hud')?.getAttribute('data-phase')).toBe('dropping');
    }
    voiceMock.primeVoiceGesture.mockClear();
    voiceMock.cancelVoiceGesturePrime.mockClear();
    dispatchPointer(input, 'pointerdown', 180, 500, 2);
    expect(voiceMock.primeVoiceGesture).toHaveBeenCalledTimes(1);
    if (outcome.startsWith('dropping')) {
      // Drop animation lasts 300ms; promote via horizontal slide at 280ms so #2 joins while #1 is still dropping.
      await vi.advanceTimersByTimeAsync(185);
      dispatchPointer(input, 'pointermove', 206, 500, 2);
      await vi.advanceTimersByTimeAsync(95);
    } else {
      await vi.advanceTimersByTimeAsync(350);
    }
    expect(voiceMock.startListening).toHaveBeenCalledTimes(2);
    if (outcome.endsWith('cancel')) {
      dispatchPointer(input, 'pointercancel', 180, 500, 2);
      await vi.advanceTimersByTimeAsync(0);
      expect(voiceMock.stopListening).toHaveBeenCalled();
    } else {
      expect(voiceMock.cancelVoiceGesturePrime).not.toHaveBeenCalled();
    }

    firstResult('first final tail');
    completeStop();
    await vi.advanceTimersByTimeAsync(310);
    if (!outcome.endsWith('cancel')) {
      expect(voiceMock.startListening).toHaveBeenCalledTimes(2);
      expect(voiceMock.cancelVoiceGesturePrime).not.toHaveBeenCalled();
      voiceMock.partialHandler?.('second phrase');
      dispatchPointer(input, 'pointerup', 180, 500, 2);
      await vi.advanceTimersByTimeAsync(310);
      expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
        text: expect.stringContaining('second phrase'),
      }));
    } else {
      expect(voiceMock.startListening).toHaveBeenCalledTimes(2);
    }
  });

  it('primes capture immediately at t=0 on pointerdown when permitted, cancels cleanly on short tap/scroll without blocking focus, and skips priming when uncached', async () => {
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

    const input = document.querySelector('.controls-input') as HTMLElement;

    // 1. Uncached permission -> pointerdown must NOT prime at t=0
    voiceMock.needsPointerDownGesturePrime.mockReturnValue(false);
    dispatchPointer(input, 'pointerdown', 180, 500, 91);
    expect(voiceMock.primeVoiceGesture).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60);
    dispatchPointer(input, 'pointerup', 180, 500, 91);
    await vi.advanceTimersByTimeAsync(0);
    expect(document.activeElement).toBe(input);
    input.blur();

    // 2. Cached permission -> pointerdown primes at t=0; short tap at 80ms focuses composer AND cancels prime
    voiceMock.needsPointerDownGesturePrime.mockReturnValue(true);
    voiceMock.primeVoiceGesture.mockClear();
    voiceMock.cancelVoiceGesturePrime.mockClear();
    dispatchPointer(input, 'pointerdown', 180, 500, 92);
    expect(voiceMock.primeVoiceGesture).toHaveBeenCalledTimes(1);
    expect(voiceMock.primeVoiceGesture).toHaveBeenCalledWith(expect.objectContaining({ deferAudioPause: true }));
    expect(voiceMock.startListening).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(80);
    dispatchPointer(input, 'pointerup', 180, 500, 92);
    await vi.advanceTimersByTimeAsync(0);
    expect(voiceMock.cancelVoiceGesturePrime).toHaveBeenCalled();
    expect(voiceMock.startListening).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute('contenteditable')).toBe('true');
    input.blur();

    // 3. Vertical scroll abort cancels prime without focusing composer or starting hold
    voiceMock.primeVoiceGesture.mockClear();
    voiceMock.cancelVoiceGesturePrime.mockClear();
    dispatchPointer(input, 'pointerdown', 180, 500, 93);
    expect(voiceMock.primeVoiceGesture).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60);
    dispatchPointer(input, 'pointermove', 180, 550, 93);
    expect(voiceMock.cancelVoiceGesturePrime).toHaveBeenCalledTimes(1);
    expect(voiceMock.startListening).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(input);
    dispatchPointer(input, 'pointerup', 180, 550, 93);
    await vi.advanceTimersByTimeAsync(0);

    // 4. Holding past 175ms adopts the t=0 prime via startListening() without cancelling first
    voiceMock.primeVoiceGesture.mockClear();
    voiceMock.cancelVoiceGesturePrime.mockClear();
    dispatchPointer(input, 'pointerdown', 180, 500, 94);
    expect(voiceMock.primeVoiceGesture).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(350);
    expect(voiceMock.cancelVoiceGesturePrime).not.toHaveBeenCalled();
    expect(voiceMock.startListening).toHaveBeenCalledTimes(1);
    dispatchPointer(input, 'pointerup', 180, 500, 94);
    await vi.advanceTimersByTimeAsync(300);
  });

  it('preserves Tab keyboard navigation from empty desktop composer onto replacement external voice button and activates via Enter/Space in 1280px chromium', { timeout: 60000 }, async () => {
    vi.useRealTimers();
    const require = createRequire(import.meta.url);
    const browserType = (require('playwright') as typeof import('playwright')).chromium;
    if (!existsSync(browserType.executablePath())) {
      return;
    }
    const testDir = dirname(fileURLToPath(import.meta.url));
    const webDir = resolve(testDir, '../..');
    const stylesCss = readFileSync(resolve(webDir, 'src/styles.css'), 'utf8');

    const entrySource = `
      import { h, render } from 'preact';
      (globalThis as any).preactH = h;
      import { SessionControls } from './src/components/SessionControls.tsx';
      const ws = { connected: true, send: () => {}, sendSessionCommand: () => {}, onMessage: () => () => {} };
      const session = { name: 'deck_main', project: 'main', role: 'main', agentType: 'claude-code-sdk', state: 'idle', runtimeType: 'transport', projectDir: '/tmp/project' };
      const quickData = { data: { history: [], sessionHistory: {}, commands: [], phrases: [] }, loaded: true, recordHistory: () => {}, addCommand: () => {}, addPhrase: () => {}, removeCommand: () => {}, removePhrase: () => {}, removeHistory: () => {}, removeSessionHistory: () => {}, clearHistory: () => {}, clearSessionHistory: () => {} };
      render(<SessionControls ws={ws} activeSession={session} quickData={quickData} sessions={[]} subSessions={[]} />, document.getElementById('app'));
    `;

    const bundleCode = execFileSync(
      process.execPath,
      [
        '-e',
        `
        const esbuild = require(require('path').resolve(process.cwd(), 'node_modules/esbuild'));
        const entry = process.env.BUILD_ENTRY;
        const stubPlugin = {
          name: 'chromium-desktop-tab-stubs',
          setup(build) {
            build.onResolve({ filter: /^\\.\\/VoiceInput\\.js$/ }, (args) =>
              args.importer.endsWith('SessionControls.tsx') ? { path: 'voice-input-stub', namespace: 'stub' } : null,
            );
            build.onResolve({ filter: /^\\.\\/VoiceOverlay\\.js$/ }, (args) =>
              args.importer.endsWith('SessionControls.tsx') ? { path: 'voice-overlay-stub', namespace: 'stub' } : null,
            );
            build.onResolve({ filter: /^react-i18next$/ }, () => ({ path: 'i18n-stub', namespace: 'stub' }));
            build.onResolve({ filter: /^node:module$/ }, () => ({ path: 'node-module-stub', namespace: 'stub' }));
            build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
              if (args.path === 'node-module-stub') {
                return { contents: 'export const createRequire = () => () => ({});', loader: 'js' };
              }
              if (args.path === 'voice-input-stub') {
                return {
                  contents: 'export const isAvailable=()=>true;export const prewarm=()=>{};export const primeVoiceGesture=()=>false;export const cancelVoiceGesturePrime=()=>{};export const triggerHapticFeedback=()=>Promise.resolve();export const primeWebGesture=()=>false;export const cancelWebGesturePrime=()=>{};export const startListening=()=>Promise.resolve(true);export const stopListening=()=>Promise.resolve();export const onAudioLevel=()=>()=>{};export const onModelLoading=()=>()=>{};',
                  loader: 'js',
                };
              }
              if (args.path === 'voice-overlay-stub') {
                return {
                  contents: 'export const VoiceOverlay = (p) => p.open ? globalThis.preactH?.("div", { class: "mock-voice-overlay" }, globalThis.preactH?.("button", { class: "mock-voice-close", onClick: p.onClose }, "close")) : null;',
                  loader: 'js',
                };
              }
              return { contents: 'export const useTranslation = () => ({ t: (k) => k, i18n: { language: "en" } });', loader: 'js' };
            });
          },
        };
        esbuild.build({
          stdin: { contents: entry, resolveDir: process.cwd(), loader: 'tsx' },
          absWorkingDir: process.cwd(),
          bundle: true,
          format: 'iife',
          write: false,
          jsx: 'automatic',
          jsxImportSource: 'preact',
          tsconfig: require('path').resolve(process.cwd(), 'tsconfig.json'),
          plugins: [stubPlugin],
        }).then((built) => {
          process.stdout.write(built.outputFiles[0].text);
        }).catch((err) => {
          console.error(err);
          process.exit(1);
        });
        `,
      ],
      {
        cwd: webDir,
        env: { ...process.env, BUILD_ENTRY: entrySource },
        encoding: 'utf8',
        maxBuffer: 20 * 1024 * 1024,
      },
    );

    const browser = await browserType.launch({ headless: true });
    try {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      await page.route('https://imcodes.test/**', async (route) => {
        if (route.request().url() === 'https://imcodes.test/') {
          await route.fulfill({
            status: 200,
            contentType: 'text/html; charset=utf-8',
            body: `<!doctype html><html><head><style>${stylesCss}</style></head><body><div id="app"></div></body></html>`,
          });
          return;
        }
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      });

      await page.goto('https://imcodes.test/');
      await page.addScriptTag({ content: bundleCode });
      await page.waitForSelector('button[data-voice-trigger="desktop"]');

      // Focus empty desktop composer -> desktop mic stays stationary in utility bar and switches intent to inline
      await page.click('.controls-input');
      await page.waitForSelector('button[data-voice-trigger="desktop"][data-voice-intent="inline"]');

      // Press Tab -> focus must land on stationary desktop external mic (never drop to body),
      // and Enter must activate VoiceOverlay
      await page.keyboard.press('Tab');
      const afterTab = await page.evaluate(() => ({
        activeTrigger: (document.activeElement as HTMLElement | null)?.getAttribute('data-voice-trigger') ?? null,
        activeTag: document.activeElement?.tagName ?? null,
        embeddedCount: document.querySelectorAll('.btn-voice-embedded').length,
      }));
      expect(afterTab).toEqual({
        activeTrigger: 'desktop',
        activeTag: 'BUTTON',
        embeddedCount: 0,
      });

      await page.keyboard.press('Enter');
      await page.waitForSelector('.mock-voice-overlay');
      await page.click('.mock-voice-close');

      // Repeat with Space activation
      await page.click('.controls-input');
      await page.waitForSelector('button[data-voice-trigger="desktop"][data-voice-intent="inline"]');
      await page.keyboard.press('Tab');
      expect(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.getAttribute('data-voice-trigger'))).toBe('desktop');
      await page.keyboard.press('Space');
      await page.waitForSelector('.mock-voice-overlay');
      await page.click('.mock-voice-close');

      // Normal blur outside (click body) restores overlay visual state without stealing focus to external mic
      await page.click('.controls-input');
      await page.waitForSelector('button[data-voice-trigger="desktop"][data-voice-intent="inline"]');
      await page.evaluate(() => {
        (document.querySelector('.controls-input') as HTMLElement).blur();
      });
      await page.waitForSelector('button[data-voice-trigger="desktop"][data-voice-intent="overlay"]');
      expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
    } finally {
      await browser.close();
    }
  });

  it('aligns mobile compact Send cleanly across 320px/390px single-line, multiline, and expanded layouts without text overlap or overflow in chromium', { timeout: 60000 }, async () => {
    vi.useRealTimers();
    const require = createRequire(import.meta.url);
    const browserType = (require('playwright') as typeof import('playwright')).chromium;
    if (!existsSync(browserType.executablePath())) {
      return;
    }
    const testDir = dirname(fileURLToPath(import.meta.url));
    const webDir = resolve(testDir, '../..');
    const stylesCss = readFileSync(resolve(webDir, 'src/styles.css'), 'utf8');

    const entrySource = `
      import { h, render } from 'preact';
      (globalThis as any).preactH = h;
      import { SessionControls } from './src/components/SessionControls.tsx';
      const ws = { connected: true, send: () => {}, sendSessionCommand: (cmd, payload) => { (window.__sentCommands = window.__sentCommands || []).push({ cmd, payload }); }, onMessage: () => () => {} };
      const session = { name: 'deck_main', project: 'main', role: 'main', agentType: 'claude-code-sdk', state: 'idle', runtimeType: 'transport', projectDir: '/tmp/project' };
      const quickData = { data: { history: [], sessionHistory: {}, commands: [], phrases: [] }, loaded: true, recordHistory: () => {}, addCommand: () => {}, addPhrase: () => {}, removeCommand: () => {}, removePhrase: () => {}, removeHistory: () => {}, removeSessionHistory: () => {}, clearHistory: () => {}, clearSessionHistory: () => {} };
      render(<SessionControls ws={ws} activeSession={session} quickData={quickData} sessions={[]} subSessions={[]} serverId="srv-1" />, document.getElementById('app'));
    `;

    const bundleCode = execFileSync(
      process.execPath,
      [
        '-e',
        `
        const esbuild = require(require('path').resolve(process.cwd(), 'node_modules/esbuild'));
        const entry = process.env.BUILD_ENTRY;
        const stubPlugin = {
          name: 'chromium-mobile-send-stubs',
          setup(build) {
            build.onResolve({ filter: /^\\.\\/VoiceInput\\.js$/ }, (args) =>
              args.importer.endsWith('SessionControls.tsx') ? { path: 'voice-input-stub', namespace: 'stub' } : null,
            );
            build.onResolve({ filter: /^\\.\\/VoiceOverlay\\.js$/ }, (args) =>
              args.importer.endsWith('SessionControls.tsx') ? { path: 'voice-overlay-stub', namespace: 'stub' } : null,
            );
            build.onResolve({ filter: /^react-i18next$/ }, () => ({ path: 'i18n-stub', namespace: 'stub' }));
            build.onResolve({ filter: /^node:module$/ }, () => ({ path: 'node-module-stub', namespace: 'stub' }));
            build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
              if (args.path === 'node-module-stub') {
                return { contents: 'export const createRequire = () => () => ({});', loader: 'js' };
              }
              if (args.path === 'voice-input-stub') {
                return {
                  contents: 'export const isAvailable=()=>true;export const prewarm=()=>{};export const primeVoiceGesture=()=>false;export const cancelVoiceGesturePrime=()=>{};export const triggerHapticFeedback=()=>Promise.resolve();export const primeWebGesture=()=>false;export const cancelWebGesturePrime=()=>{};export const startListening=async(onResult,onListeningChange)=>{window.__mobileSendVoice={onResult,onListeningChange};onListeningChange?.(true);return true;};export const stopListening=async()=>{window.__mobileSendVoice?.onListeningChange?.(false);};export const onAudioLevel=()=>()=>{};export const onModelLoading=()=>()=>{};',
                  loader: 'js',
                };
              }
              if (args.path === 'voice-overlay-stub') {
                return { contents: 'export const VoiceOverlay = () => null;', loader: 'js' };
              }
              return { contents: 'export const useTranslation = () => ({ t: (k) => k, i18n: { language: "en" } });', loader: 'js' };
            });
          },
        };
        esbuild.build({
          stdin: { contents: entry, resolveDir: process.cwd(), loader: 'tsx' },
          absWorkingDir: process.cwd(),
          bundle: true,
          format: 'iife',
          write: false,
          jsx: 'automatic',
          jsxImportSource: 'preact',
          tsconfig: require('path').resolve(process.cwd(), 'tsconfig.json'),
          plugins: [stubPlugin],
        }).then((built) => {
          process.stdout.write(built.outputFiles[0].text);
        }).catch((err) => {
          console.error(err);
          process.exit(1);
        });
        `,
      ],
      {
        cwd: webDir,
        env: { ...process.env, BUILD_ENTRY: entrySource },
        encoding: 'utf8',
        maxBuffer: 20 * 1024 * 1024,
      },
    );

    const browser = await browserType.launch({ headless: true });
    try {
      for (const width of [390, 320]) {
        const context = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: true });
        const page = await context.newPage();
        await page.route('https://imcodes.test/**', async (route) => {
          if (route.request().url() === 'https://imcodes.test/') {
            await route.fulfill({
              status: 200,
              contentType: 'text/html; charset=utf-8',
              body: `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${stylesCss}</style></head><body><div id="app"></div></body></html>`,
            });
            return;
          }
          await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
        });

        await page.goto('https://imcodes.test/');
        await page.evaluate(() => { (window as any).__sentCommands = []; });
        await page.addScriptTag({ content: bundleCode });
        await page.waitForSelector('.btn-voice-embedded');
        await page.waitForSelector('.btn-paste-embedded');
        const initialDefaultMetrics = await page.evaluate(() => {
          const composer = document.querySelector('.controls-composer')!.getBoundingClientRect();
          const trailing = document.querySelector('.controls-composer-trailing-actions')!.getBoundingClientRect();
          const attach = document.querySelector('.btn-attachment-embedded')!.getBoundingClientRect();
          return {
            hasReserveClass: !!document.querySelector('.controls-composer-trailing-reserve-send, .controls-composer-with-reserve-send'),
            hasSendWhileEmpty: !!document.querySelector('.btn-send-embedded-compact'),
            trailingPaddingRight: getComputedStyle(document.querySelector('.controls-composer-trailing-actions')!).paddingRight,
            attachRightmost: Math.abs(attach.right - trailing.right) <= 1,
            trailingRightInset: composer.right - trailing.right,
          };
        });
        expect(initialDefaultMetrics.hasReserveClass).toBe(false);
        expect(initialDefaultMetrics.hasSendWhileEmpty).toBe(false);
        expect(initialDefaultMetrics.trailingPaddingRight).toBe('0px');
        expect(initialDefaultMetrics.attachRightmost).toBe(true);
        expect(Math.abs(initialDefaultMetrics.trailingRightInset - 5)).toBeLessThanOrEqual(1);

        // Focus + type single-line text -> [mic][paste][+][send]
        await page.evaluate(() => {
          const el = document.querySelector('.controls-input') as HTMLElement;
          el.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
          el.textContent = 'hello';
          el.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await page.waitForSelector('.btn-send-embedded-compact');

        const singleLineMetrics = await page.evaluate(() => {
          const docOverflow = document.documentElement.scrollWidth > window.innerWidth;
          const composer = document.querySelector('.controls-composer')!.getBoundingClientRect();
          const input = document.querySelector('.controls-input') as HTMLElement;
          const inputRect = input.getBoundingClientRect();
          const trailing = document.querySelector('.controls-composer-trailing-actions')!.getBoundingClientRect();
          const send = document.querySelector('.btn-send-embedded-compact')!.getBoundingClientRect();
          const mic = document.querySelector('.btn-voice-embedded-compact')!.getBoundingClientRect();
          const paste = document.querySelector('.btn-paste-embedded')!.getBoundingClientRect();
          const paddingRight = Number.parseFloat(getComputedStyle(input).paddingRight);
          return {
            docOverflow,
            trailingInside: trailing.left >= inputRect.left && trailing.right <= composer.right + 0.5,
            paddingCoversTrailing: paddingRight >= (composer.right - trailing.left),
            sendWidth: Math.round(send.width),
            sendHeight: Math.round(send.height),
            pasteRightOfMic: paste.left >= mic.right,
            sendRightOfPaste: send.left >= paste.right,
            sendRightmost: Math.abs(send.right - trailing.right) <= 1,
            sendBottomAligned: Math.abs(send.bottom - trailing.bottom) <= 1,
          };
        });
        expect(singleLineMetrics).toEqual({
          docOverflow: false,
          trailingInside: true,
          paddingCoversTrailing: true,
          sendWidth: 28,
          sendHeight: 28,
          pasteRightOfMic: true,
          sendRightOfPaste: true,
          sendRightmost: true,
          sendBottomAligned: true,
        });

        // Multiline: [+] stacks above toggle, input reclaims full width (padding-right <= 20px),
        // and trailing [mic][paste][send] moves to a static row below .controls-input without overlapping text
        await page.evaluate(() => {
          const input = document.querySelector('.controls-input') as HTMLDivElement;
          input.textContent = 'first line\nsecond line';
          input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await page.waitForSelector('.controls-mobile-multiline .btn-send-embedded-compact');
        const multilineMetrics = await page.evaluate(() => {
          const docOverflow = document.documentElement.scrollWidth > window.innerWidth;
          const composer = document.querySelector('.controls-composer')!.getBoundingClientRect();
          const input = document.querySelector('.controls-input') as HTMLElement;
          const inputRect = input.getBoundingClientRect();
          const trailingEl = document.querySelector('.controls-composer-trailing-actions') as HTMLElement;
          const trailing = trailingEl.getBoundingClientRect();
          const paddingRight = Number.parseFloat(getComputedStyle(input).paddingRight);
          const trailingPosition = getComputedStyle(trailingEl).position;
          const trailingClasses = Array.from(document.querySelectorAll('.controls-composer-trailing-actions > *')).map((n) => (n as HTMLElement).className);
          return {
            docOverflow,
            paddingRightNarrow: paddingRight <= 20,
            trailingPosition,
            trailingBelowInput: trailing.top >= inputRect.bottom - 1,
            trailingInsideComposer: trailing.right <= composer.right + 0.5 && trailing.bottom <= composer.bottom + 0.5,
            trailingCount: trailingClasses.length,
          };
        });
        expect(multilineMetrics).toEqual({
          docOverflow: false,
          paddingRightNarrow: true,
          trailingPosition: 'static',
          trailingBelowInput: true,
          trailingInsideComposer: true,
          trailingCount: 3,
        });

        // Expanded fullscreen mobile composer: vertical right-edge stack (Voice top, Send bottom) with single-column padding-right
        await page.click('.btn-input-expand');
        await page.waitForSelector('.controls-composer-mobile-expanded .btn-send-embedded-compact');
        const expandedMetrics = await page.evaluate(() => {
          const input = document.querySelector('.controls-input') as HTMLElement;
          const send = document.querySelector('.btn-send-embedded-compact')!.getBoundingClientRect();
          const mic = document.querySelector('.btn-voice-embedded-compact')!.getBoundingClientRect();
          const paste = document.querySelector('.btn-paste-embedded')!.getBoundingClientRect();
          return {
            width: Math.round(send.width),
            height: Math.round(send.height),
            columnAligned: Math.abs((send.left + send.right) / 2 - (mic.left + mic.right) / 2) <= 1,
            voiceTopPasteMidSendBottom: mic.bottom <= paste.top + 0.5 && paste.bottom <= send.top + 0.5,
            paddingRightNarrow: Number.parseFloat(getComputedStyle(input).paddingRight || '0') <= 56,
          };
        });
        expect(expandedMetrics).toEqual({
          width: 30,
          height: 30,
          columnAligned: true,
          voiceTopPasteMidSendBottom: true,
          paddingRightNarrow: true,
        });

        // Wait for expansion's deferred focus, then blur before collapsing so
        // the collapse's own deferred focus() must produce a real focus transition.
        // Merely seeing an already-focused input doesn't prove that timer ran.
        await page.waitForFunction(() => document.activeElement === document.querySelector('.controls-input'));
        await page.locator('.controls-input').blur();
        await page.waitForFunction(() => document.activeElement !== document.querySelector('.controls-input'));
        await page.click('.btn-input-expand-floating');
        await page.waitForFunction(() => !document.querySelector('.controls-composer-mobile-expanded') && document.activeElement === document.querySelector('.controls-input'));

        // Now blur to keep the text without the keyboard, verify compact Send
        // stays enabled, then send and clear back to idle.
        await page.evaluate(() => {
          (document.querySelector('.controls-input') as HTMLElement).blur();
        });
        await page.waitForFunction(() => document.activeElement !== document.querySelector('.controls-input'));
        const blurredCompactSendState = await page.evaluate(() => {
          const send = document.querySelector('.btn-send-embedded-compact') as HTMLButtonElement | null;
          return {
            activeIsInput: document.activeElement === document.querySelector('.controls-input'),
            sendExists: !!send,
            sendDisabled: send ? send.disabled : null,
          };
        });
        expect(blurredCompactSendState).toEqual({
          activeIsInput: false,
          sendExists: true,
          sendDisabled: false,
        });
        await page.click('.btn-send-embedded-compact');
        await page.waitForFunction(() => {
          return !document.querySelector('.btn-voice-embedded-compact')
            && !document.querySelector('.btn-send-embedded-compact')
            && !!document.querySelector('.btn-paste-embedded');
        });
        const sentState = await page.evaluate(() => ({
          sent: (window as any).__sentCommands,
          sendExists: !!document.querySelector('.btn-send-embedded-compact'),
          micCompact: !!document.querySelector('.btn-voice-embedded-compact'),
          pasteExists: !!document.querySelector('.btn-paste-embedded'),
        }));
        expect(sentState).toEqual({
          sent: [expect.objectContaining({ cmd: 'send', payload: expect.objectContaining({ text: 'first line\nsecond line' }) })],
          sendExists: false,
          micCompact: false,
          pasteExists: true,
        });
        await context.close();
      }
    } finally {
      await browser.close();
    }
  });

  it('keeps 390px .layout mobile multiline input full-width without single/multiline oscillation on "Daemon 有做r2加速" and lays out split upload horizontally in chromium', { timeout: 60000 }, async () => {
    vi.useRealTimers();
    const require = createRequire(import.meta.url);
    const browserType = (require('playwright') as typeof import('playwright')).chromium;
    if (!existsSync(browserType.executablePath())) {
      return;
    }
    const testDir = dirname(fileURLToPath(import.meta.url));
    const webDir = resolve(testDir, '../..');
    const stylesCss = readFileSync(resolve(webDir, 'src/styles.css'), 'utf8');

    const entrySource = `
      import { h, render } from 'preact';
      (globalThis as any).preactH = h;
      import { SessionControls } from './src/components/SessionControls.tsx';
      import { setServerR2RelayEnabled } from './src/r2-relay-preference.js';
      setServerR2RelayEnabled(true);
      const ws = { connected: true, send: () => {}, sendSessionCommand: () => {}, onMessage: () => () => {} };
      const session = { name: 'deck_main', project: 'main', role: 'main', agentType: 'claude-code-sdk', state: 'idle', runtimeType: 'process', projectDir: '/tmp/project' };
      const quickData = { data: { history: [], sessionHistory: {}, commands: [], phrases: [] }, loaded: true, recordHistory: () => {}, addCommand: () => {}, addPhrase: () => {}, removeCommand: () => {}, removePhrase: () => {}, removeHistory: () => {}, removeSessionHistory: () => {}, clearHistory: () => {}, clearSessionHistory: () => {} };
      render(
        <div class="layout">
          <div class="main">
            <SessionControls ws={ws} activeSession={session} quickData={quickData} sessions={[]} subSessions={[]} serverId="srv-1" />
          </div>
        </div>,
        document.getElementById('app'),
      );
    `;

    const bundleCode = execFileSync(
      process.execPath,
      [
        '-e',
        `
        const esbuild = require(require('path').resolve(process.cwd(), 'node_modules/esbuild'));
        const entry = process.env.BUILD_ENTRY;
        const stubPlugin = {
          name: 'chromium-mobile-multiline-layout-stubs',
          setup(build) {
            build.onResolve({ filter: /^\\.\\/VoiceInput\\.js$/ }, (args) =>
              args.importer.endsWith('SessionControls.tsx') ? { path: 'voice-input-stub', namespace: 'stub' } : null,
            );
            build.onResolve({ filter: /^\\.\\/VoiceOverlay\\.js$/ }, (args) =>
              args.importer.endsWith('SessionControls.tsx') ? { path: 'voice-overlay-stub', namespace: 'stub' } : null,
            );
            build.onResolve({ filter: /^react-i18next$/ }, () => ({ path: 'i18n-stub', namespace: 'stub' }));
            build.onResolve({ filter: /^node:module$/ }, () => ({ path: 'node-module-stub', namespace: 'stub' }));
            build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
              if (args.path === 'node-module-stub') {
                return { contents: 'export const createRequire = () => () => ({});', loader: 'js' };
              }
              if (args.path === 'voice-input-stub') {
                return {
                  contents: 'export const isAvailable=()=>true;export const prewarm=()=>{};export const primeVoiceGesture=()=>false;export const cancelVoiceGesturePrime=()=>{};export const triggerHapticFeedback=()=>Promise.resolve();export const primeWebGesture=()=>false;export const cancelWebGesturePrime=()=>{};export const startListening=async()=>true;export const stopListening=async()=>{};export const onAudioLevel=()=>()=>{};export const onModelLoading=()=>()=>{};',
                  loader: 'js',
                };
              }
              if (args.path === 'voice-overlay-stub') {
                return { contents: 'export const VoiceOverlay = () => null;', loader: 'js' };
              }
              return { contents: 'export const useTranslation = () => ({ t: (k) => k, i18n: { language: "en" } });', loader: 'js' };
            });
          },
        };
        esbuild.build({
          stdin: { contents: entry, resolveDir: process.cwd(), loader: 'tsx' },
          absWorkingDir: process.cwd(),
          bundle: true,
          format: 'iife',
          write: false,
          jsx: 'automatic',
          jsxImportSource: 'preact',
          tsconfig: require('path').resolve(process.cwd(), 'tsconfig.json'),
          plugins: [stubPlugin],
        }).then((built) => {
          process.stdout.write(built.outputFiles[0].text);
        }).catch((err) => {
          console.error(err);
          process.exit(1);
        });
        `,
      ],
      {
        cwd: webDir,
        env: { ...process.env, BUILD_ENTRY: entrySource },
        encoding: 'utf8',
        maxBuffer: 20 * 1024 * 1024,
      },
    );

    const browser = await browserType.launch({ headless: true });
    try {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
      const page = await context.newPage();
      await page.route('https://imcodes.test/**', async (route) => {
        if (route.request().url() === 'https://imcodes.test/') {
          await route.fulfill({
            status: 200,
            contentType: 'text/html; charset=utf-8',
            body: `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${stylesCss}</style></head><body><div id="app"></div></body></html>`,
          });
          return;
        }
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      });

      await page.goto('https://imcodes.test/');
      await page.addScriptTag({ content: bundleCode });
      await page.waitForSelector('.btn-paste-embedded');

      // Short text remains single-line
      await page.evaluate(() => {
        const input = document.querySelector('.controls-input') as HTMLDivElement;
        input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
        input.textContent = 'hi';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await page.waitForSelector('.btn-send-embedded-compact');
      expect(await page.evaluate(() => !!document.querySelector('.controls-mobile-multiline'))).toBe(false);

      // Phrase near the single-line trailing wrap threshold enters multiline cleanly and reclaims full width
      await page.evaluate(() => {
        const input = document.querySelector('.controls-input') as HTMLDivElement;
        input.textContent = 'Daemon 有做r2加速';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await page.waitForSelector('.controls-mobile-multiline .btn-send-embedded-compact');

      // Additional input must NOT oscillate back to single-line even though the reclaimed line fits in 1 visual row
      await page.evaluate(() => {
        const input = document.querySelector('.controls-input') as HTMLDivElement;
        input.textContent = 'Daemon 有做r2加速吗';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await page.waitForTimeout(50);

      const layoutMetrics = await page.evaluate(() => {
        const docOverflow = document.documentElement.scrollWidth > window.innerWidth;
        const isMultiline = !!document.querySelector('.controls-mobile-multiline');
        const composer = document.querySelector('.controls-composer')!.getBoundingClientRect();
        const input = document.querySelector('.controls-input') as HTMLElement;
        const inputRect = input.getBoundingClientRect();
        const trailingEl = document.querySelector('.controls-composer-trailing-actions') as HTMLElement;
        const trailing = trailingEl.getBoundingClientRect();
        const directBtn = document.querySelector('[data-testid="composer-upload-direct-btn"]')!.getBoundingClientRect();
        const relayBtn = document.querySelector('[data-testid="composer-r2-upload-btn"]')!.getBoundingClientRect();
        const style = getComputedStyle(input);
        return {
          docOverflow,
          isMultiline,
          paddingRight: Number.parseFloat(style.paddingRight),
          inputFullWidth: Math.abs(inputRect.width - composer.width) <= 1,
          trailingPosition: getComputedStyle(trailingEl).position,
          trailingBelowInput: trailing.top >= inputRect.bottom - 1,
          trailingInsideComposer: trailing.right <= composer.right + 0.5 && trailing.bottom <= composer.bottom + 0.5,
          splitHorizontalRow: directBtn.right <= relayBtn.left + 1 && Math.abs((directBtn.top + directBtn.bottom) / 2 - (relayBtn.top + relayBtn.bottom) / 2) <= 2,
          measuringClassLingering: input.classList.contains('controls-input-measuring-singleline'),
        };
      });
      expect(layoutMetrics).toEqual({
        docOverflow: false,
        isMultiline: true,
        paddingRight: 14,
        inputFullWidth: true,
        trailingPosition: 'static',
        trailingBelowInput: true,
        trailingInsideComposer: true,
        splitHorizontalRow: true,
        measuringClassLingering: false,
      });

      // Deleting text back below single-line wrap threshold and clearing to empty restores single-line layout
      await page.evaluate(() => {
        const input = document.querySelector('.controls-input') as HTMLDivElement;
        input.textContent = 'hi';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await page.waitForFunction(() => !document.querySelector('.controls-mobile-multiline'));
      await page.evaluate(() => {
        const input = document.querySelector('.controls-input') as HTMLDivElement;
        input.textContent = 'Daemon 有做r2加速';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await page.waitForSelector('.controls-mobile-multiline .btn-send-embedded-compact');
      await page.evaluate(() => {
        const input = document.querySelector('.controls-input') as HTMLDivElement;
        input.textContent = '';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await page.waitForFunction(() => !document.querySelector('.controls-mobile-multiline'));
      await context.close();
    } finally {
      await browser.close();
    }
  });

  it('never opens Hold-to-Talk on slow (220ms/349ms) or minor wobbly (16-22px) single taps, defers cancelVoiceGesturePrime off el.focus(), reinforces dropped click focus, and clears deferred cancel before rapid hold', async () => {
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

    const input = document.querySelector('.controls-input') as HTMLElement;
    const resetUnfocused = async () => {
      input.blur();
      fireEvent.blur(input);
      await vi.advanceTimersByTimeAsync(0);
      expect(input.getAttribute('contenteditable')).toBe('false');
    };

    // 1. Slow taps (220ms and 349ms) MUST focus composer without popping up .voice-hold-hud or starting voice
    for (const [idx, holdMs] of ([220, 349] as const).entries()) {
      dispatchPointer(input, 'pointerdown', 180, 500, 200 + idx);
      await vi.advanceTimersByTimeAsync(holdMs);
      expect(document.querySelector('.voice-hold-hud')).toBeNull();
      expect(voiceMock.startListening).not.toHaveBeenCalled();
      dispatchPointer(input, 'pointerup', 180, 500, 200 + idx);
      await vi.advanceTimersByTimeAsync(0);
      expect(document.activeElement).toBe(input);
      expect(input.getAttribute('contenteditable')).toBe('true');
      expect(document.querySelector('.voice-hold-hud')).toBeNull();
      expect(voiceMock.startListening).not.toHaveBeenCalled();
      await resetUnfocused();
    }

    // 2. Minor wobbly tap (dx=16..22px) falls back to typing focus and never triggers voice HUD
    for (const [idx, dx] of ([16, 22] as const).entries()) {
      dispatchPointer(input, 'pointerdown', 180, 500, 210 + idx);
      await vi.advanceTimersByTimeAsync(200);
      dispatchPointer(input, 'pointermove', 180 + dx, 502, 210 + idx);
      expect(document.querySelector('.voice-hold-hud')).toBeNull();
      expect(voiceMock.startListening).not.toHaveBeenCalled();
      dispatchPointer(input, 'pointerup', 180 + dx, 502, 210 + idx);
      await vi.advanceTimersByTimeAsync(0);
      expect(document.activeElement).toBe(input);
      expect(input.getAttribute('contenteditable')).toBe('true');
      expect(document.querySelector('.voice-hold-hud')).toBeNull();
      await resetUnfocused();
    }

    // 3. Deferred prime cancel: pointerup focuses synchronously BEFORE cancelVoiceGesturePrime() runs,
    // executes cancelVoiceGesturePrime() on tick 0, and rapid tap->blur->tap->hold flushes old cancel BEFORE priming new hold
    voiceMock.needsPointerDownGesturePrime.mockReturnValue(true);
    voiceMock.primeVoiceGesture.mockClear();
    voiceMock.cancelVoiceGesturePrime.mockClear();
    dispatchPointer(input, 'pointerdown', 180, 500, 220);
    expect(voiceMock.primeVoiceGesture).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60);
    dispatchPointer(input, 'pointerup', 180, 500, 220);
    expect(document.activeElement).toBe(input);
    // Cancel has NOT run synchronously on the el.focus() frame
    expect(voiceMock.cancelVoiceGesturePrime).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(voiceMock.cancelVoiceGesturePrime).toHaveBeenCalledTimes(1);
    await resetUnfocused();

    // Rapid tap -> blur -> tap -> hold BEFORE advanceTimersByTimeAsync(0):
    voiceMock.primeVoiceGesture.mockClear();
    voiceMock.cancelVoiceGesturePrime.mockClear();
    dispatchPointer(input, 'pointerdown', 180, 500, 221);
    await vi.advanceTimersByTimeAsync(50);
    dispatchPointer(input, 'pointerup', 180, 500, 221);
    expect(voiceMock.cancelVoiceGesturePrime).not.toHaveBeenCalled();
    // Immediate blur + second pointerdown (hold) before timer(0) runs:
    input.blur();
    fireEvent.blur(input);
    dispatchPointer(input, 'pointerdown', 180, 500, 222);
    // Old cancel flushed BEFORE new prime; new prime was NOT cancelled after priming
    expect(voiceMock.cancelVoiceGesturePrime).toHaveBeenCalledTimes(1);
    expect(voiceMock.primeVoiceGesture).toHaveBeenCalledTimes(2);
    expect(
      voiceMock.cancelVoiceGesturePrime.mock.invocationCallOrder[0]!,
    ).toBeLessThan(voiceMock.primeVoiceGesture.mock.invocationCallOrder[1]!);
    await vi.advanceTimersByTimeAsync(350);
    expect(voiceMock.cancelVoiceGesturePrime).toHaveBeenCalledTimes(1);
    expect(voiceMock.startListening).toHaveBeenCalledTimes(1);
    dispatchPointer(input, 'pointerup', 180, 500, 222);
    await vi.advanceTimersByTimeAsync(300);
    await resetUnfocused();

    // 4. Touch pointerup -> WKWebView drops focus / shifts layout + blurs before click ->
    // paired click preserves pre-focus middle caret instead of moving to end or shifted coords;
    // DOM focus+selection already present still receives genuine-gesture focus({ preventScroll: true });
    // failed pointerup focus keeps confirmation alive for compat-shield click.
    voiceMock.needsPointerDownGesturePrime.mockReturnValue(false);
    const zoom = 1.25;
    applyUiScale(125);
    const draft = 'hello world middle';
    input.textContent = draft;
    const textNode = input.firstChild as Text;
    const origCreateRange = document.createRange.bind(document);
    const origInputGetRect = input.getBoundingClientRect;
    const origRootGetRect = document.documentElement.getBoundingClientRect;
    document.documentElement.getBoundingClientRect = () => ({
      left: 0, top: 0, right: 312, bottom: 600, width: 312, height: 600, x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect);
    input.getBoundingClientRect = () => ({
      left: 10, top: 490, right: 290, bottom: 530, width: 280, height: 40, x: 10, y: 490, toJSON: () => ({}),
    } as DOMRect);
    const createRangeSpy = vi.spyOn(document, 'createRange').mockImplementation(() => {
      const r = origCreateRange();
      r.getClientRects = (() => {
        if (r.startContainer === textNode && r.endContainer === textNode) {
          if (r.startOffset === 0 && r.endOffset === draft.length) {
            return [{ left: 20, top: 500, right: 20 + draft.length * 10, bottom: 520, width: draft.length * 10, height: 20, x: 20, y: 500, toJSON: () => ({}) }] as unknown as DOMRectList;
          }
          if (r.endOffset > r.startOffset) {
            const l = 20 + r.startOffset * 10;
            return [{ left: l, top: 500, right: l + 10, bottom: 520, width: 10, height: 20, x: l, y: 500, toJSON: () => ({}) }] as unknown as DOMRectList;
          }
        }
        return [] as unknown as DOMRectList;
      }) as unknown as () => DOMRectList;
      return r;
    });
    const origInputFocus = input.focus.bind(input);
    const focusSpy = vi.spyOn(input, 'focus');
    // x=82 hits index 6 (20 + 6*10 = 80..90); shifted click x=172 hits index 15 (20 + 15*10 = 170..180)
    const tapX = 82 * zoom;
    const tapY = 510 * zoom;
    const shiftedX = 172 * zoom;
    const shiftedY = 510 * zoom;
    try {
      // 4a. Non-empty middle tap: pointerup focuses at offset 6, then blur + layout shift before click -> click restores focus + caret 6
      dispatchPointer(input, 'pointerdown', tapX, tapY, 230, 'touch');
      await vi.advanceTimersByTimeAsync(50);
      dispatchPointer(input, 'pointerup', tapX, tapY, 230, 'touch');
      expect(document.activeElement).toBe(input);
      expect(window.getSelection()?.focusNode).toBe(textNode);
      expect(window.getSelection()?.focusOffset).toBe(6);

      // Simulate WKWebView layout shift + full blur + cleared selection between pointerup and click
      input.blur();
      fireEvent.blur(input);
      window.getSelection()?.removeAllRanges();
      expect(document.activeElement).not.toBe(input);

      fireEvent.click(input, { clientX: shiftedX, clientY: shiftedY, detail: 1 });
      expect(document.activeElement).toBe(input);
      expect(input.getAttribute('contenteditable')).toBe('true');
      expect(window.getSelection()?.focusNode).toBe(textNode);
      expect(window.getSelection()?.focusOffset).toBe(6);
      await resetUnfocused();

      // 4b. DOM activeElement + selection already inside input: touchend & click still run genuine-gesture focus({ preventScroll: true })
      // and keep pre-focus caret 6; subsequent focused tap moves caret normally to shifted offset 15.
      focusSpy.mockClear();
      dispatchPointer(input, 'pointerdown', tapX, tapY, 231, 'touch');
      await vi.advanceTimersByTimeAsync(50);
      dispatchPointer(input, 'pointerup', tapX, tapY, 231, 'touch');
      expect(document.activeElement).toBe(input);
      expect(window.getSelection()?.focusOffset).toBe(6);
      const callsAfterPointerUp = focusSpy.mock.calls.length;
      expect(callsAfterPointerUp).toBeGreaterThanOrEqual(1);

      fireEvent.touchEnd(input);
      expect(focusSpy.mock.calls.length).toBe(callsAfterPointerUp + 1);
      expect(focusSpy.mock.calls[callsAfterPointerUp]?.[0]).toEqual({ preventScroll: true });
      expect(window.getSelection()?.focusOffset).toBe(6);

      fireEvent.click(input, { clientX: shiftedX, clientY: shiftedY, detail: 1 });
      expect(focusSpy.mock.calls.length).toBe(callsAfterPointerUp + 2);
      expect(focusSpy.mock.calls[callsAfterPointerUp + 1]?.[0]).toEqual({ preventScroll: true });
      expect(window.getSelection()?.focusNode).toBe(textNode);
      expect(window.getSelection()?.focusOffset).toBe(6);

      // Next focused tap at (shiftedX, shiftedY) is normal focused caret placement (confirmation was consumed) -> lands at 15
      fireEvent.click(input, { clientX: shiftedX, clientY: shiftedY, detail: 1 });
      expect(window.getSelection()?.focusNode).toBe(textNode);
      expect(window.getSelection()?.focusOffset).toBe(15);
      await resetUnfocused();

      // 4c. First pointerup focus fails (activeElement stays unfocused) -> shield keeps confirmation alive and shifted click outside composer applies focus + caret 6
      focusSpy.mockImplementationOnce(() => {});
      dispatchPointer(input, 'pointerdown', tapX, tapY, 232, 'touch');
      await vi.advanceTimersByTimeAsync(50);
      dispatchPointer(input, 'pointerup', tapX, tapY, 232, 'touch');
      expect(document.activeElement).not.toBe(input);

      focusSpy.mockImplementation(origInputFocus);
      const outside = document.createElement('div');
      document.body.appendChild(outside);
      try {
        const compatClick = new MouseEvent('click', { bubbles: true, cancelable: true, clientX: shiftedX, clientY: shiftedY, detail: 1 });
        outside.dispatchEvent(compatClick);
        expect(compatClick.defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(input);
        expect(input.getAttribute('contenteditable')).toBe('true');
        expect(window.getSelection()?.focusNode).toBe(textNode);
        expect(window.getSelection()?.focusOffset).toBe(6);
      } finally {
        outside.remove();
      }
    } finally {
      focusSpy.mockRestore();
      createRangeSpy.mockRestore();
      input.getBoundingClientRect = origInputGetRect;
      document.documentElement.getBoundingClientRect = origRootGetRect;
      applyUiScale(100);
    }
  });

  it('silently primes delayed-prime (@capgo/fallback) and late-warmed holds at 140ms before the 350ms HUD without lagging fast taps or flashing HUD on slow taps', async () => {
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

    const input = document.querySelector('.controls-input') as HTMLElement;
    expect(voiceMock.prewarm).toHaveBeenCalledWith({ requestPermission: false });

    // Simulate granted @capgo/platformFallback: t=0 non-blocking prime is false, full prime capability is true.
    voiceMock.needsNonBlockingComposerPointerDownPrime.mockReturnValue(false);
    voiceMock.needsPointerDownGesturePrime.mockReturnValue(true);

    // 1. Fast tap (100ms < 140ms) never triggers primeVoiceGesture, never shows HUD, and focuses cleanly.
    voiceMock.primeVoiceGesture.mockClear();
    voiceMock.cancelVoiceGesturePrime.mockClear();
    dispatchPointer(input, 'pointerdown', 180, 500, 301);
    expect(voiceMock.primeVoiceGesture).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(voiceMock.primeVoiceGesture).not.toHaveBeenCalled();
    dispatchPointer(input, 'pointerup', 180, 500, 301);
    await vi.advanceTimersByTimeAsync(200);
    expect(voiceMock.primeVoiceGesture).not.toHaveBeenCalled();
    expect(document.querySelector('.voice-hold-hud')).toBeNull();
    expect(document.activeElement).toBe(input);
    input.blur();
    fireEvent.blur(input);

    // 2. Slow tap (220ms: after 140ms silent prime, before 350ms HUD) silently primes at 140ms,
    // cancels cleanly at 220ms without showing Voice HUD, and focuses composer cleanly.
    voiceMock.primeVoiceGesture.mockClear();
    voiceMock.cancelVoiceGesturePrime.mockClear();
    dispatchPointer(input, 'pointerdown', 180, 500, 302);
    expect(voiceMock.primeVoiceGesture).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(139);
    expect(voiceMock.primeVoiceGesture).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); // 140ms
    expect(voiceMock.primeVoiceGesture).toHaveBeenCalledTimes(1);
    expect(voiceMock.primeVoiceGesture).toHaveBeenCalledWith(expect.objectContaining({ deferAudioPause: true }));
    expect(voiceMock.startListening).not.toHaveBeenCalled();
    expect(document.querySelector('.voice-hold-hud')).toBeNull();

    await vi.advanceTimersByTimeAsync(80); // 220ms
    dispatchPointer(input, 'pointerup', 180, 500, 302);
    await vi.advanceTimersByTimeAsync(0);
    expect(voiceMock.cancelVoiceGesturePrime).toHaveBeenCalledTimes(1);
    expect(voiceMock.startListening).not.toHaveBeenCalled();
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
    expect(document.querySelector('.voice-hold-hud')).toBeNull();
    expect(document.activeElement).toBe(input);
    input.blur();
    fireEvent.blur(input);

    // 3. Early scroll abort (<140ms) cancels the 140ms early-prime timer so primeVoiceGesture never fires.
    voiceMock.primeVoiceGesture.mockClear();
    voiceMock.cancelVoiceGesturePrime.mockClear();
    dispatchPointer(input, 'pointerdown', 180, 500, 303);
    await vi.advanceTimersByTimeAsync(80);
    dispatchPointer(input, 'pointermove', 180, 555, 303);
    await vi.advanceTimersByTimeAsync(120);
    expect(voiceMock.primeVoiceGesture).not.toHaveBeenCalled();
    expect(document.querySelector('.voice-hold-hud')).toBeNull();
    dispatchPointer(input, 'pointerup', 180, 555, 303);

    // 4. Full hold past 350ms adopts the 140ms silent capture without cancelling and preserves opening speech.
    voiceMock.primeVoiceGesture.mockClear();
    voiceMock.cancelVoiceGesturePrime.mockClear();
    voiceMock.startListening.mockImplementationOnce(async (onResult, onListeningChange) => {
      voiceMock.partialHandler = onResult;
      voiceMock.listeningHandler = onListeningChange ?? null;
      onListeningChange?.(true);
      onResult('提前录到的开头几个字', false);
      return true;
    });
    dispatchPointer(input, 'pointerdown', 180, 500, 304);
    await vi.advanceTimersByTimeAsync(140);
    expect(voiceMock.primeVoiceGesture).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.voice-hold-hud')).toBeNull();

    await vi.advanceTimersByTimeAsync(210); // 350ms total -> HUD opens and adopts
    expect(voiceMock.cancelVoiceGesturePrime).not.toHaveBeenCalled();
    expect(voiceMock.startListening).toHaveBeenCalledTimes(1);
    const hud = document.querySelector('.voice-hold-hud');
    expect(hud).not.toBeNull();
    expect(document.querySelector('.voice-hold-hud-transcript')?.textContent).toBe('提前录到的开头几个字');

    dispatchPointer(input, 'pointerup', 180, 500, 304);
    await vi.advanceTimersByTimeAsync(300);
    expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
      text: '提前录到的开头几个字',
    }));

    // 5. Cold cache at t=0 becomes warm before 140ms -> 140ms timer picks it up silently before 350ms HUD.
    voiceMock.primeVoiceGesture.mockClear();
    voiceMock.needsPointerDownGesturePrime.mockReturnValue(false);
    dispatchPointer(input, 'pointerdown', 180, 500, 305);
    expect(voiceMock.primeVoiceGesture).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(80);
    voiceMock.needsPointerDownGesturePrime.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(60); // 140ms
    expect(voiceMock.primeVoiceGesture).toHaveBeenCalledTimes(1);
    dispatchPointer(input, 'pointerup', 180, 500, 305);
    await vi.advanceTimersByTimeAsync(0);
    expect(voiceMock.cancelVoiceGesturePrime).toHaveBeenCalledTimes(1);
  });

  it('triggers silent early capture when late async readiness arrives at ~180ms after 140ms, handles bounded 230ms fallback, and aborts without priming if released at 165ms', async () => {
    let resolvePrewarm!: () => void;
    voiceMock.prewarm.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolvePrewarm = resolve;
        }),
    );
    voiceMock.needsNonBlockingComposerPointerDownPrime.mockReturnValue(false);
    voiceMock.needsComposerHoldGesturePrime.mockReturnValue(false);
    voiceMock.needsPointerDownGesturePrime.mockReturnValue(false);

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

    const input = document.querySelector('.controls-input') as HTMLElement;
    expect(voiceMock.prewarm).toHaveBeenCalledWith({ requestPermission: false });

    // 1. Late readiness arriving at 180ms via prewarm completion primes immediately before 350ms HUD.
    dispatchPointer(input, 'pointerdown', 180, 500, 401);
    expect(voiceMock.primeVoiceGesture).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(140);
    expect(voiceMock.primeVoiceGesture).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(40); // t=180ms
    voiceMock.needsComposerHoldGesturePrime.mockReturnValue(true);
    voiceMock.needsPointerDownGesturePrime.mockReturnValue(true);
    resolvePrewarm();
    await vi.advanceTimersByTimeAsync(0);
    expect(voiceMock.primeVoiceGesture).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.voice-hold-hud')).toBeNull();

    // HUD opens at 350ms and adopts silently primed capture without restarting.
    await vi.advanceTimersByTimeAsync(170);
    expect(document.querySelector('.voice-hold-hud')).not.toBeNull();
    expect(voiceMock.startListening).toHaveBeenCalledTimes(1);
    dispatchPointer(input, 'pointerup', 180, 500, 401);
    await vi.advanceTimersByTimeAsync(300);

    // 2. If released at 165ms while still waiting on readiness, 180ms settlement & 230ms timer never prime.
    voiceMock.primeVoiceGesture.mockClear();
    voiceMock.cancelVoiceGesturePrime.mockClear();
    voiceMock.needsComposerHoldGesturePrime.mockReturnValue(false);
    voiceMock.needsPointerDownGesturePrime.mockReturnValue(false);
    let resolveLateCancelPrewarm!: () => void;
    voiceMock.prewarm.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveLateCancelPrewarm = resolve;
        }),
    );
    document.dispatchEvent(new Event('visibilitychange')); // trigger pending prewarm while visible

    dispatchPointer(input, 'pointerdown', 180, 500, 402);
    await vi.advanceTimersByTimeAsync(140);
    expect(voiceMock.primeVoiceGesture).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(25); // t=165ms
    dispatchPointer(input, 'pointerup', 180, 500, 402);
    await vi.advanceTimersByTimeAsync(15); // t=180ms after pointerup
    voiceMock.needsComposerHoldGesturePrime.mockReturnValue(true);
    voiceMock.needsPointerDownGesturePrime.mockReturnValue(true);
    resolveLateCancelPrewarm();
    await vi.advanceTimersByTimeAsync(200);
    expect(voiceMock.primeVoiceGesture).not.toHaveBeenCalled();
    expect(document.querySelector('.voice-hold-hud')).toBeNull();
    input.blur();
    fireEvent.blur(input);
    await vi.advanceTimersByTimeAsync(0);

    // 3. Even without a prewarm settlement callback, synchronous external readiness flip after 140ms is picked up by bounded 230ms retry before 350ms HUD.
    voiceMock.primeVoiceGesture.mockClear();
    voiceMock.needsComposerHoldGesturePrime.mockReturnValue(false);
    voiceMock.needsPointerDownGesturePrime.mockReturnValue(false);
    dispatchPointer(input, 'pointerdown', 180, 500, 403);
    await vi.advanceTimersByTimeAsync(180);
    expect(voiceMock.primeVoiceGesture).not.toHaveBeenCalled();
    voiceMock.needsComposerHoldGesturePrime.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(50); // t=230ms
    expect(voiceMock.primeVoiceGesture).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.voice-hold-hud')).toBeNull();
    dispatchPointer(input, 'pointerup', 180, 500, 403);
    await vi.advanceTimersByTimeAsync(0);
    expect(voiceMock.cancelVoiceGesturePrime).toHaveBeenCalled();
  });

  it('recovers immediately after 6 consecutive hold-to-talk cancel cycles and completes a 7th hold-to-send', async () => {
    vi.useFakeTimers();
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

      const input = document.querySelector('.controls-input') as HTMLElement;
      for (let i = 0; i < 6; i += 1) {
        const ptrId = 500 + i;
        dispatchPointer(input, 'pointerdown', 200, 500, ptrId);
        await vi.advanceTimersByTimeAsync(350);
        // Simulate active recording on alternating cycles to exercise both pre-recording and active cancels.
        if (i % 2 === 1) {
          voiceMock.listeningHandler?.(true);
          await vi.advanceTimersByTimeAsync(0);
        }
        dispatchPointer(input, 'pointermove', 60, 500, ptrId);
        await vi.advanceTimersByTimeAsync(0);
        dispatchPointer(input, 'pointerup', 60, 500, ptrId);
        await vi.advanceTimersByTimeAsync(0);
        expect(document.querySelector('.voice-hold-hud')).toBeNull();

        if (i % 2 === 0) {
          input.blur();
          fireEvent.blur(input);
          await vi.advanceTimersByTimeAsync(0);
        }
      }

      expect(voiceMock.stopListening).toHaveBeenCalledTimes(6);
      for (const call of voiceMock.stopListening.mock.calls) {
        expect(call[0]).toEqual({ abort: true });
      }

      // 7th hold starts cleanly, recognizes speech, and sends on release
      dispatchPointer(input, 'pointerdown', 200, 500, 599);
      await vi.advanceTimersByTimeAsync(350);
      expect(voiceMock.startListening).toHaveBeenCalledTimes(7);
      voiceMock.listeningHandler?.(true);
      voiceMock.partialHandler?.('第七次正常发送');
      dispatchPointer(input, 'pointerup', 200, 500, 599);
      await vi.advanceTimersByTimeAsync(300);

      expect(ws.sendSessionCommand).toHaveBeenCalledTimes(1);
      expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
        text: '第七次正常发送',
      }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('coordinates deferred abort drains across slide, pointercancel, orphan visibilitychange, and abort timeout so primeVoiceGesture never collides with stopListening', async () => {
    vi.useFakeTimers();
    try {
      voiceMock.needsPointerDownGesturePrime.mockReturnValue(true);
      voiceMock.needsNonBlockingComposerPointerDownPrime.mockReturnValue(true);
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

      const input = document.querySelector('.controls-input') as HTMLElement;
      let releaseDeferredStop!: () => void;

      // Cycle 1: active hold -> slide-to-cancel with deferred stopListening -> immediate next pointerdown defers prime until drain settles
      dispatchPointer(input, 'pointerdown', 200, 500, 701);
      await vi.advanceTimersByTimeAsync(350);
      voiceMock.listeningHandler?.(true);
      voiceMock.stopListening.mockImplementationOnce(
        () => new Promise<void>((resolve) => { releaseDeferredStop = resolve; }),
      );
      dispatchPointer(input, 'pointermove', 60, 500, 701);
      await vi.advanceTimersByTimeAsync(0);
      dispatchPointer(input, 'pointerup', 60, 500, 701);
      await vi.advanceTimersByTimeAsync(0);
      expect(voiceMock.stopListening).toHaveBeenCalledTimes(1);

      voiceMock.primeVoiceGesture.mockClear();
      dispatchPointer(input, 'pointerdown', 200, 500, 702);
      expect(voiceMock.primeVoiceGesture).toHaveBeenCalledTimes(1);

      releaseDeferredStop();
      await vi.advanceTimersByTimeAsync(0);

      // Cycle 2: pointercancel with deferred stopListening
      await vi.advanceTimersByTimeAsync(350);
      voiceMock.listeningHandler?.(true);
      voiceMock.stopListening.mockImplementationOnce(
        () => new Promise<void>((resolve) => { releaseDeferredStop = resolve; }),
      );
      dispatchPointer(input, 'pointercancel', 200, 500, 702);
      await vi.advanceTimersByTimeAsync(0);
      expect(voiceMock.stopListening).toHaveBeenCalledTimes(2);
      releaseDeferredStop();
      await vi.advanceTimersByTimeAsync(0);

      // Cycle 3: orphan interruption via visibilitychange=hidden while holding + deferred stopListening
      input.blur();
      fireEvent.blur(input);
      await vi.advanceTimersByTimeAsync(0);
      dispatchPointer(input, 'pointerdown', 200, 500, 703);
      await vi.advanceTimersByTimeAsync(350);
      voiceMock.listeningHandler?.(true);
      voiceMock.stopListening.mockImplementationOnce(
        () => new Promise<void>((resolve) => { releaseDeferredStop = resolve; }),
      );
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
      expect(voiceMock.stopListening).toHaveBeenCalledTimes(3);
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      releaseDeferredStop();
      await vi.advanceTimersByTimeAsync(0);

      // Cycles 4-5: active slide-cancels + permanently hung stopListening hitting 2000ms abort barrier timeout
      for (let i = 0; i < 2; i += 1) {
        const ptrId = 704 + i;
        dispatchPointer(input, 'pointerdown', 200, 500, ptrId);
        await vi.advanceTimersByTimeAsync(350);
        voiceMock.listeningHandler?.(true);
        if (i === 1) {
          voiceMock.stopListening.mockImplementationOnce(() => new Promise<void>(() => {}));
        }
        dispatchPointer(input, 'pointermove', 60, 500, ptrId);
        dispatchPointer(input, 'pointerup', 60, 500, ptrId);
        await vi.advanceTimersByTimeAsync(0);
      }

      // Immediately hold while hung stopListening is active: primes immediately without blocking on prior abort drain
      voiceMock.primeVoiceGesture.mockClear();
      dispatchPointer(input, 'pointerdown', 200, 500, 706);
      expect(voiceMock.primeVoiceGesture).toHaveBeenCalledTimes(1);
      dispatchPointer(input, 'pointerup', 200, 500, 706);
      await vi.advanceTimersByTimeAsync(0);
      input.blur();
      fireEvent.blur(input);
      await vi.advanceTimersByTimeAsync(0);

      // 7th hold primes & transcribes cleanly after the 2000ms abort drain barrier timeout cleared!
      voiceMock.primeVoiceGesture.mockClear();
      dispatchPointer(input, 'pointerdown', 200, 500, 707);
      expect(voiceMock.primeVoiceGesture).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(350);
      voiceMock.listeningHandler?.(true);
      voiceMock.partialHandler?.('超时屏障恢复后正常发送');
      dispatchPointer(input, 'pointerup', 200, 500, 707);
      await vi.advanceTimersByTimeAsync(300);

      expect(ws.sendSessionCommand).toHaveBeenCalledTimes(1);
      expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
        text: '超时屏障恢复后正常发送',
      }));
    } finally {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      vi.useRealTimers();
    }
  });

  it('repeated hold-with-silence cycles and background switches leave composer unlocked and next spoken hold functional', async () => {
    vi.useFakeTimers();
    try {
      voiceMock.startListening.mockImplementation(async (
        onResult: (partial: string) => void,
        onListeningChange?: (listening: boolean) => void,
        onError?: (error: string) => void,
      ) => {
        voiceMock.partialHandler = onResult;
        voiceMock.listeningHandler = onListeningChange ?? null;
        voiceMock.errorHandler = onError ?? null;
        onListeningChange?.(true);
        return true;
      });
      voiceMock.stopListening.mockImplementation(async () => {
        voiceMock.listeningHandler?.(false);
      });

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

      const composer = document.querySelector('.controls-composer') as HTMLElement;
      const input = document.querySelector('.controls-input') as HTMLElement;
      expect(composer.classList.contains('controls-composer-voice-holding')).toBe(false);

      // 3 rapid hold + silence + release cycles
      for (let i = 0; i < 3; i += 1) {
        const ptrId = 800 + i;
        dispatchPointer(input, 'pointerdown', 200, 500, ptrId);
        await vi.advanceTimersByTimeAsync(350);
        expect(composer.classList.contains('controls-composer-voice-holding')).toBe(true);
        expect(input.getAttribute('contenteditable')).toBe('false');
        // Empty silence hold; native may even emit ended listeningChange(false) before release
        if (i === 1) {
          voiceMock.listeningHandler?.(false);
          await vi.advanceTimersByTimeAsync(0);
        }
        dispatchPointer(input, 'pointerup', 200, 500, ptrId);
        await vi.advanceTimersByTimeAsync(0);
        expect(composer.classList.contains('controls-composer-voice-holding')).toBe(false);
        expect(document.querySelector('.voice-hold-error-banner')).toBeNull();
        expect(document.querySelector('.voice-hold-hud')).toBeNull();
      }

      // Hold silently and switch app (visibilitychange=hidden): immediately aborts & unlocks composer
      dispatchPointer(input, 'pointerdown', 200, 500, 810);
      await vi.advanceTimersByTimeAsync(350);
      expect(composer.classList.contains('controls-composer-voice-holding')).toBe(true);
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
      expect(composer.classList.contains('controls-composer-voice-holding')).toBe(false);
      expect(document.querySelector('.voice-hold-hud')).toBeNull();
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });

      // Short tap focuses and enables typing cleanly; blur returns to voice-ready
      dispatchPointer(input, 'pointerdown', 200, 500, 812);
      dispatchPointer(input, 'pointerup', 200, 500, 812);
      await vi.advanceTimersByTimeAsync(0);
      expect(input.getAttribute('contenteditable')).toBe('true');
      input.blur();
      fireEvent.blur(input);
      await vi.advanceTimersByTimeAsync(0);

      // Subsequent spoken hold starts, transcribes, and sends cleanly
      dispatchPointer(input, 'pointerdown', 200, 500, 811);
      await vi.advanceTimersByTimeAsync(350);
      voiceMock.partialHandler?.('静音恢复正常');
      dispatchPointer(input, 'pointerup', 200, 500, 811);
      await vi.advanceTimersByTimeAsync(300);

      expect(ws.sendSessionCommand).toHaveBeenCalledTimes(1);
      expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
        text: '静音恢复正常',
      }));
      expect(composer.classList.contains('controls-composer-voice-holding')).toBe(false);
    } finally {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      vi.useRealTimers();
    }
  });

  it('surfaces errors cleanly and recovers within bounded timeouts on post-release stuck start, false start, drain error, and non-silent empty transcript', async () => {
    vi.useFakeTimers();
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

      const input = document.querySelector('.controls-input') as HTMLElement;
      const resetToUnfocused = async () => {
        input.blur();
        fireEvent.blur(input);
        await vi.advanceTimersByTimeAsync(0);
        expect(input.getAttribute('contenteditable')).toBe('false');
      };

      // 1. Stuck startPromise after finger release -> bounded by 10s start watchdog (not 30s!) + surfaces timeout error + immediate retry
      voiceMock.startListening.mockImplementationOnce(() => new Promise<boolean>(() => {}));
      voiceMock.stopListening.mockImplementationOnce(async () => {});
      dispatchPointer(input, 'pointerdown', 200, 500, 901);
      await vi.advanceTimersByTimeAsync(350);
      dispatchPointer(input, 'pointerup', 200, 500, 901);
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('.voice-hold-hud')).toBeNull();
      expect(document.querySelector('.voice-hold-error-banner')?.textContent).toBe('voice.error');
      expect(input.getAttribute('contenteditable')).toBe('true');

      await resetToUnfocused();

      // 2. startListening resolving false AFTER finger release -> surfaces error (not silent close)
      let releaseLateFalse!: (v: boolean) => void;
      voiceMock.startListening.mockImplementationOnce(() => new Promise<boolean>((r) => { releaseLateFalse = r; }));
      voiceMock.stopListening.mockImplementationOnce(async () => { releaseLateFalse(false); });
      dispatchPointer(input, 'pointerdown', 200, 500, 902);
      await vi.advanceTimersByTimeAsync(350);
      dispatchPointer(input, 'pointerup', 200, 500, 902);
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('.voice-hold-hud')).toBeNull();
      expect(document.querySelector('.voice-hold-error-banner')?.textContent).toBe('voice.error');

      await resetToUnfocused();

      // 3. Error emitted while draining -> closes HUD, shrinks 30s drain to 2.5s, and allows retry after 2.5s
      let releaseHungStop!: () => void;
      voiceMock.startListening.mockImplementationOnce(async (_r, onL, onE) => {
        voiceMock.listeningHandler = onL ?? null;
        voiceMock.errorHandler = onE ?? null;
        onL?.(true);
        return true;
      });
      voiceMock.stopListening.mockImplementationOnce(() => new Promise<void>((r) => { releaseHungStop = r; }));
      dispatchPointer(input, 'pointerdown', 200, 500, 903);
      await vi.advanceTimersByTimeAsync(350);
      dispatchPointer(input, 'pointerup', 200, 500, 903);
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('.voice-hold-hud')?.getAttribute('data-phase')).toBe('draining');

      voiceMock.errorHandler?.('stop_drain_timeout');
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('.voice-hold-hud')).toBeNull();
      expect(document.querySelector('.voice-hold-error-banner')?.textContent).toBe('voice.error');

      await vi.advanceTimersByTimeAsync(2_500);
      await vi.advanceTimersByTimeAsync(0);
      releaseHungStop?.();
      voiceMock.stopListening.mockImplementation(async () => { voiceMock.listeningHandler?.(false); });
      await resetToUnfocused();

      // 4. Non-silent captured speech (audio level > 0.02) ending with empty transcript -> surfaces No speech recognized
      voiceMock.startListening.mockImplementationOnce(async (onR, onL) => {
        voiceMock.partialHandler = onR;
        voiceMock.listeningHandler = onL ?? null;
        onL?.(true);
        return true;
      });
      dispatchPointer(input, 'pointerdown', 200, 500, 904);
      await vi.advanceTimersByTimeAsync(350);
      voiceMock.levelHandler?.(0.35);
      dispatchPointer(input, 'pointerup', 200, 500, 904);
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('.voice-hold-hud')).toBeNull();
      expect(document.querySelector('.voice-hold-error-banner')?.textContent).toBe('voice.error');
      expect(ws.sendSessionCommand).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('allows immediate (<2.5s) and >2.5s follow-up holds after empty-audio hung stop, shows clear feedback on busy recoverable hold, and preserves waiting pointers across timeout retire', async () => {
    vi.useFakeTimers();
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

      const input = document.querySelector('.controls-input') as HTMLElement;
      const resetToUnfocused = async () => {
        input.blur();
        fireEvent.blur(input);
        await vi.advanceTimersByTimeAsync(0);
      };

      // 1. Hold 1 fires onListeningChange(true) with ZERO live audio & ZERO text, and hung stop.
      //    Immediate retry (<2.5s, NO prime) MUST retire Hold 1 cleanly, isolate old callbacks, and start Hold 2!
      let hold1Listening!: (listening: boolean) => void;
      let hold1Partial!: (text: string) => void;
      let hold1Error!: (err: string) => void;
      let releaseHungStop1!: () => void;
      voiceMock.startListening.mockImplementationOnce(async (onR, onL, onE) => {
        hold1Partial = onR;
        hold1Listening = onL!;
        hold1Error = onE!;
        onL?.(true);
        return true;
      });
      voiceMock.stopListening.mockImplementationOnce(() => new Promise<void>((r) => { releaseHungStop1 = r; }));

      dispatchPointer(input, 'pointerdown', 200, 500, 950);
      await vi.advanceTimersByTimeAsync(350);
      dispatchPointer(input, 'pointerup', 200, 500, 950);
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('.voice-hold-hud')?.getAttribute('data-phase')).toBe('draining');

      // Immediately start Hold 2 (<2.5s, unprimed) while Hold 1 stop is still hung
      voiceMock.startListening.mockImplementationOnce(async (onR, onL, onE) => {
        voiceMock.partialHandler = onR;
        voiceMock.listeningHandler = onL ?? null;
        voiceMock.errorHandler = onE ?? null;
        onL?.(true);
        return true;
      });
      voiceMock.stopListening.mockImplementationOnce(async () => {
        voiceMock.listeningHandler?.(false);
      });
      dispatchPointer(input, 'pointerdown', 200, 500, 951);
      await vi.advanceTimersByTimeAsync(350);
      expect(voiceMock.startListening).toHaveBeenCalledTimes(2);
      expect(document.querySelector('.voice-hold-hud')?.getAttribute('data-phase')).toBe('recording');

      // Stale callbacks from Hold 1 must NOT corrupt Hold 2!
      hold1Partial('旧回调串扰');
      hold1Listening(false);
      hold1Error('stale_boom');
      releaseHungStop1();
      await vi.advanceTimersByTimeAsync(0);
      expect(document.querySelector('.voice-hold-hud')?.getAttribute('data-phase')).toBe('recording');

      voiceMock.partialHandler?.('第二次直接成功');
      dispatchPointer(input, 'pointerup', 200, 500, 951);
      await vi.advanceTimersByTimeAsync(300);
      expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
        text: '第二次直接成功',
      }));

      // 2. Empty-audio hung stop (>2.5s wait before retry) retires at pointerdown (not 28s-30s)
      voiceMock.startListening.mockImplementationOnce(async (_onR, onL) => {
        onL?.(true);
        return true;
      });
      voiceMock.stopListening.mockImplementationOnce(() => new Promise<void>(() => {}));
      dispatchPointer(input, 'pointerdown', 200, 500, 952);
      await vi.advanceTimersByTimeAsync(350);
      dispatchPointer(input, 'pointerup', 200, 500, 952);
      await vi.advanceTimersByTimeAsync(2_600);

      voiceMock.startListening.mockImplementationOnce(async (onR, onL) => {
        voiceMock.partialHandler = onR;
        voiceMock.listeningHandler = onL ?? null;
        onL?.(true);
        return true;
      });
      voiceMock.stopListening.mockImplementationOnce(async () => {
        voiceMock.listeningHandler?.(false);
      });
      dispatchPointer(input, 'pointerdown', 200, 500, 953);
      await vi.advanceTimersByTimeAsync(350);
      expect(voiceMock.startListening).toHaveBeenCalledTimes(4);
      voiceMock.partialHandler?.('超时阈值后快速恢复');
      dispatchPointer(input, 'pointerup', 200, 500, 953);
      await vi.advanceTimersByTimeAsync(300);
      expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
        text: '超时阈值后快速恢复',
      }));

      // 3. Confirmed unprimed long hold rejected while recoverable Hold 1 drains -> explicit feedback banner (short tap stays silent)
      let releaseSlowRecStop!: () => void;
      voiceMock.startListening.mockImplementationOnce(async (onR, onL) => {
        voiceMock.partialHandler = onR;
        voiceMock.listeningHandler = onL ?? null;
        onL?.(true);
        return true;
      });
      voiceMock.stopListening.mockImplementationOnce(() => new Promise<void>((r) => { releaseSlowRecStop = r; }));
      dispatchPointer(input, 'pointerdown', 200, 500, 954);
      await vi.advanceTimersByTimeAsync(350);
      voiceMock.partialHandler?.('可恢复文本');
      dispatchPointer(input, 'pointerup', 200, 500, 954);
      await vi.advanceTimersByTimeAsync(0);

      // Confirmed 350ms hold while Hold 1 is still draining -> rescues Hold 1 text, detaches drain, starts Hold 2 immediately without error banner!
      dispatchPointer(input, 'pointerdown', 200, 500, 955);
      await vi.advanceTimersByTimeAsync(350);
      expect(document.querySelector('.voice-hold-error-banner')).toBeNull();
      expect(voiceMock.startListening).toHaveBeenCalledTimes(6);
      voiceMock.partialHandler?.('续录文本');
      dispatchPointer(input, 'pointerup', 200, 500, 955);
      await vi.advanceTimersByTimeAsync(300);
      expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
        text: expect.stringContaining('续录文本'),
      }));
      releaseSlowRecStop();
      await vi.advanceTimersByTimeAsync(0);
      await resetToUnfocused();

      // 4. Subsequent hold while Hold 1 had live audio & hung stop starts immediately without waiting 30s!
      voiceMock.needsPointerDownGesturePrime.mockReturnValue(true);
      voiceMock.startListening.mockImplementationOnce(async (_onR, onL) => {
        onL?.(true);
        return true;
      });
      voiceMock.stopListening.mockImplementationOnce(() => new Promise<void>(() => {}));
      dispatchPointer(input, 'pointerdown', 200, 500, 956);
      await vi.advanceTimersByTimeAsync(350);
      voiceMock.levelHandler?.(0.35);
      dispatchPointer(input, 'pointerup', 200, 500, 956);
      await vi.advanceTimersByTimeAsync(0);

      // Hold 2 primes and activates immediately at 350ms without waiting on Hold 1's hung stop
      voiceMock.startListening.mockImplementationOnce(async (onR, onL) => {
        voiceMock.partialHandler = onR;
        voiceMock.listeningHandler = onL ?? null;
        onL?.(true);
        return true;
      });
      voiceMock.stopListening.mockImplementationOnce(async () => {
        voiceMock.listeningHandler?.(false);
      });
      dispatchPointer(input, 'pointerdown', 200, 500, 957);
      await vi.advanceTimersByTimeAsync(350);

      expect(voiceMock.startListening).toHaveBeenCalledTimes(8);
      expect(document.querySelector('.voice-hold-hud')?.getAttribute('data-phase')).toBe('recording');
      expect(document.querySelector('.voice-hold-error-banner')).toBeNull();
      voiceMock.partialHandler?.('等待指针保留启动');
      dispatchPointer(input, 'pointerup', 200, 500, 957);
      await vi.advanceTimersByTimeAsync(300);
      expect(ws.sendSessionCommand).toHaveBeenCalledWith('send', expect.objectContaining({
        text: '等待指针保留启动',
      }));
    } finally {
      voiceMock.needsPointerDownGesturePrime.mockReturnValue(false);
      vi.useRealTimers();
    }
  });
});
