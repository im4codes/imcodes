// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import enLocale from '../../src/i18n/locales/en.json';
import zhCNLocale from '../../src/i18n/locales/zh-CN.json';
import zhTWLocale from '../../src/i18n/locales/zh-TW.json';
import esLocale from '../../src/i18n/locales/es.json';
import ruLocale from '../../src/i18n/locales/ru.json';
import jaLocale from '../../src/i18n/locales/ja.json';
import koLocale from '../../src/i18n/locales/ko.json';

function lookupEn(key: string, params?: Record<string, unknown>): string {
  const parts = key.split('.');
  let cur: unknown = enLocale;
  for (const part of parts) {
    if (cur && typeof cur === 'object' && part in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return key;
    }
  }
  if (typeof cur !== 'string') return key;
  return cur.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => String(params?.[name] ?? `{{${name}}}`));
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: lookupEn,
  }),
}));

import {
  DEFAULT_RECORD_SHORTCUT,
  DEFAULT_SCREENSHOT_SHORTCUT,
  createDefaultPcScreenCaptureConfig,
  type PcCaptureTranslateCapabilities,
  type PcScreenCaptureConfig,
  type PcScreenCaptureState,
} from '@shared/pc-screen-capture.js';
import type { PcAppScreenCaptureBridge } from '../../src/native-platform.js';
import {
  ScreenCaptureSettingsCard,
  formatAcceleratorKeycaps,
  keyboardEventToElectronAccelerator,
} from '../../src/components/ScreenCaptureSettingsCard.js';

function makeState(overrides: Partial<PcScreenCaptureState> = {}): PcScreenCaptureState {
  const defaultCaps: PcCaptureTranslateCapabilities = {
    ocrAvailable: true,
    ocrEngine: 'apple_vision',
    translateAvailable: true,
    translateEngine: 'apple_translation',
    availableEngines: ['apple_translation'],
  };
  return {
    config: createDefaultPcScreenCaptureConfig(),
    platform: 'darwin',
    permissionStatus: 'granted',
    screenshotShortcutRegistered: true,
    recordShortcutRegistered: true,
    shortcutErrors: {},
    capabilities: defaultCaps,
    sessionCount: 2,
    recordingActive: false,
    overlayOpen: false,
    lastError: null,
    ...overrides,
  };
}

function makeBridge(initialState: PcScreenCaptureState) {
  let state = initialState;
  const getState = vi.fn(async () => state);
  const getCapabilities = vi.fn(async () => state.capabilities);
  const updateConfig = vi.fn(async (patch: Partial<PcScreenCaptureConfig>) => {
    state = { ...state, config: { ...state.config, ...patch } };
    return { ok: true as const, state };
  });
  const startScreenshot = vi.fn(async () => ({ ok: true as const, state }));
  const startRecording = vi.fn(async () => ({ ok: true as const, state }));
  const stopRecording = vi.fn(async () => ({ ok: true as const, state }));
  const openPermissionSettings = vi.fn(async () => true);
  const bridge: PcAppScreenCaptureBridge = {
    getState,
    getCapabilities,
    updateConfig,
    startScreenshot,
    startRecording,
    stopRecording,
    openPermissionSettings,
    onChanged: vi.fn(() => () => {}),
  };
  return { bridge, getState, getCapabilities, updateConfig, startScreenshot, startRecording, stopRecording, openPermissionSettings };
}

describe('ScreenCaptureSettingsCard helpers', () => {
  it('converts keyboard events to Electron accelerators and formats keycaps', () => {
    expect(keyboardEventToElectronAccelerator({
      key: 's',
      code: 'KeyS',
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: true,
    })).toBe('CommandOrControl+Shift+S');

    expect(keyboardEventToElectronAccelerator({
      key: 'Shift',
      code: 'ShiftLeft',
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: true,
    })).toBeNull();

    expect(formatAcceleratorKeycaps('CommandOrControl+Alt+A', true)).toEqual(['⌘', '⌥', 'A']);
    expect(formatAcceleratorKeycaps('CommandOrControl+Alt+A', false)).toEqual(['Ctrl', 'Alt', 'A']);
  });
});

describe('ScreenCaptureSettingsCard', () => {
  afterEach(() => {
    cleanup();
  });

  it('renders nothing when bridge is unavailable', () => {
    const { container } = render(<ScreenCaptureSettingsCard bridgeOverride={null} />);
    expect(container.innerHTML).toBe('');
  });

  it('displays shortcuts, conflict warnings, permission banner, and triggers actions', async () => {
    const state = makeState({
      permissionStatus: 'denied',
      shortcutErrors: { screenshot: 'shortcut_conflict', record: 'raw_native_exception_detail' },
    });
    const mock = makeBridge(state);
    const { getByTestId } = render(<ScreenCaptureSettingsCard bridgeOverride={mock.bridge} isMacOverride />);

    await waitFor(() => {
      expect(getByTestId('screen-capture-screenshot-keycaps').textContent).toContain('⌘');
    });
    expect(getByTestId('screen-capture-permission-warning')).toBeTruthy();
    expect(getByTestId('screen-capture-screenshot-error').textContent).toBe(
      'Shortcut conflicts with another app or system shortcut.',
    );
    expect(getByTestId('screen-capture-record-error').textContent).toBe(
      'Failed to register global shortcut.',
    );
    expect(getByTestId('screen-capture-record-error').textContent).not.toContain('raw_native_exception_detail');

    fireEvent.click(getByTestId('screen-capture-trigger-screenshot-btn'));
    expect(mock.startScreenshot).toHaveBeenCalledTimes(1);

    fireEvent.click(getByTestId('screen-capture-trigger-recording-btn'));
    expect(mock.startRecording).toHaveBeenCalledTimes(1);

    // Record custom shortcut via keydown.
    fireEvent.click(getByTestId('screen-capture-record-screenshot-btn'));
    fireEvent.keyDown(window, { key: 's', code: 'KeyS', metaKey: true, shiftKey: true });
    await waitFor(() => {
      expect(mock.updateConfig).toHaveBeenCalledWith(expect.objectContaining({
        screenshotShortcut: 'CommandOrControl+Shift+S',
      }));
    });

    // Reset back to default.
    fireEvent.click(getByTestId('screen-capture-reset-screenshot-btn'));
    await waitFor(() => {
      expect(mock.updateConfig).toHaveBeenCalledWith(expect.objectContaining({
        screenshotShortcut: DEFAULT_SCREENSHOT_SHORTCUT,
      }));
    });

    fireEvent.click(getByTestId('screen-capture-reset-record-btn'));
    await waitFor(() => {
      expect(mock.updateConfig).toHaveBeenCalledWith(expect.objectContaining({
        recordShortcut: DEFAULT_RECORD_SHORTCUT,
      }));
    });
  });

  it('shows stop recording when active, OCR-only degradation, and rejects non-loopback LLM URLs', async () => {
    const state = makeState({
      recordingActive: true,
      capabilities: {
        ocrAvailable: true,
        ocrEngine: 'apple_vision',
        translateAvailable: false,
        translateEngine: null,
        availableEngines: [],
      },
    });
    const mock = makeBridge(state);
    const { getByTestId } = render(<ScreenCaptureSettingsCard bridgeOverride={mock.bridge} isMacOverride={false} />);

    await waitFor(() => {
      expect(getByTestId('screen-capture-capability-badge').textContent).toBe('OCR only on this device');
    });

    fireEvent.click(getByTestId('screen-capture-stop-recording-btn'));
    expect(mock.stopRecording).toHaveBeenCalledTimes(1);

    fireEvent.change(getByTestId('screen-capture-target-lang-select'), { target: { value: 'ja' } });
    await waitFor(() => {
      expect(mock.updateConfig).toHaveBeenCalledWith(expect.objectContaining({ translateTargetLang: 'ja' }));
    });

    // Reject non-loopback LLM endpoint.
    const endpointInput = getByTestId('screen-capture-llm-endpoint-input');
    fireEvent.input(endpointInput, { target: { value: 'https://example.com/v1' } });
    fireEvent.click(getByTestId('screen-capture-llm-save-btn'));
    await waitFor(() => {
      expect(getByTestId('screen-capture-notice').textContent).toContain('loopback');
    });
    expect(mock.updateConfig).toHaveBeenCalledTimes(1);

    // Accept loopback LLM endpoint.
    fireEvent.input(endpointInput, { target: { value: 'http://127.0.0.1:11434' } });
    fireEvent.input(getByTestId('screen-capture-llm-model-input'), { target: { value: 'qwen2.5:7b' } });
    fireEvent.click(getByTestId('screen-capture-llm-save-btn'));
    await waitFor(() => {
      expect(mock.updateConfig).toHaveBeenCalledWith(expect.objectContaining({
        localLlmEndpoint: 'http://127.0.0.1:11434',
        localLlmModel: 'qwen2.5:7b',
      }));
    });
  });

  it('shows Apple on-device model and local LLM capability labels cleanly', async () => {
    const foundationMock = makeBridge(makeState({
      capabilities: {
        ocrAvailable: true,
        ocrEngine: 'apple_vision',
        translateAvailable: true,
        translateEngine: 'apple_foundation_models',
        availableEngines: ['apple_foundation_models'],
      },
    }));
    const first = render(<ScreenCaptureSettingsCard bridgeOverride={foundationMock.bridge} />);
    await waitFor(() => {
      expect(first.getByTestId('screen-capture-capability-badge').textContent).toBe('Apple on-device model ready');
    });
    cleanup();

    const llmMock = makeBridge(makeState({
      capabilities: {
        ocrAvailable: true,
        ocrEngine: 'windows_winrt',
        translateAvailable: true,
        translateEngine: 'local_llm',
        availableEngines: ['local_llm'],
      },
    }));
    const second = render(<ScreenCaptureSettingsCard bridgeOverride={llmMock.bridge} />);
    await waitFor(() => {
      expect(second.getByTestId('screen-capture-capability-badge').textContent).toBe('Local loopback LLM ready');
    });
  });

  it('localizes native action errors and keeps all 7 locales in parity with zero raw error templates', async () => {
    const bridgeMock = makeBridge(makeState());
    bridgeMock.startScreenshot.mockResolvedValueOnce({ ok: false as const, error: 'overlay_unavailable', state: makeState() });
    const { getByTestId } = render(<ScreenCaptureSettingsCard bridgeOverride={bridgeMock.bridge} />);

    await waitFor(() => {
      expect((getByTestId('screen-capture-trigger-screenshot-btn') as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(getByTestId('screen-capture-trigger-screenshot-btn'));
    await waitFor(() => {
      expect(getByTestId('screen-capture-notice').textContent).toBe('Capture overlay is unavailable right now.');
    });

    bridgeMock.startScreenshot.mockResolvedValueOnce({ ok: false as const, error: 'raw_unknown_internal_boom', state: makeState() });
    fireEvent.click(getByTestId('screen-capture-trigger-screenshot-btn'));
    await waitFor(() => {
      expect(getByTestId('screen-capture-notice').textContent).toBe('Failed to start capture action.');
    });

    const expectedKeys = Object.keys(enLocale.screen_capture).sort();
    for (const loc of [zhCNLocale, zhTWLocale, esLocale, ruLocale, jaLocale, koLocale]) {
      expect(Object.keys(loc.screen_capture).sort()).toEqual(expectedKeys);
      expect(JSON.stringify(loc.screen_capture)).not.toContain('{{detail}}');
    }
  });
});
