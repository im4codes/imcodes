import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { h } from 'preact';
import { render, cleanup, act, fireEvent, screen, waitFor, within } from '@testing-library/preact';
import {
  createDefaultLocalAutomationConfig,
  LOCAL_AUTOMATION_DEFAULTS,
  type LocalAutomationState,
} from '@shared/local-automation.js';
import type { PcAppLocalAutomationBridge } from '../../src/native-platform.js';
import { LocalAutomationPanel } from '../../src/components/LocalAutomationPanel.js';

const enJson = JSON.parse(
  readFileSync(path.resolve(__dirname, '../../src/i18n/locales/en.json'), 'utf8'),
) as Record<string, any>;

function lookupEn(key: string, opts?: Record<string, unknown>): string {
  const parts = key.split('.');
  let cur: any = enJson;
  for (const p of parts) {
    if (cur && typeof cur === 'object' && p in cur) cur = cur[p];
    else return key;
  }
  if (typeof cur !== 'string') return key;
  if (!opts) return cur;
  return cur.replace(/\{\{(\w+)\}\}/g, (_, k) => String(opts[k] ?? ''));
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => lookupEn(key, opts),
    i18n: { language: 'en' },
  }),
}));

function makeBaseState(overrides: Partial<LocalAutomationState> = {}): LocalAutomationState {
  const config = createDefaultLocalAutomationConfig();
  return {
    available: true,
    running: true,
    reason: null,
    configPath: '/tmp/test-user-data/local-automation.json',
    config,
    pcLocked: false,
    proximityUnlockEnabled: false,
    proximityUnlock: {
      edgeReachable: true,
      supported: true,
      autoUnlockConfigured: true,
      enabled: false,
      screenLocked: false,
      remoteControlLocked: false,
    },
    bluetoothDevices: [
      { id: 'bt-paired-1', name: 'Pixel Watch', paired: true, connected: true, rssi: -52 },
      { id: 'bt-unpaired-2', name: 'Neighbor Beacon', paired: false, connected: false, rssi: -88 },
    ],
    phoneDevices: [
      { id: 'ph-android-1', platform: 'android', name: 'Pixel 9', connected: true },
    ],
    ...overrides,
  };
}

function makeMockBridge(initialState: LocalAutomationState): PcAppLocalAutomationBridge & {
  updateConfig: ReturnType<typeof vi.fn>;
  upsertRule: ReturnType<typeof vi.fn>;
  deleteRule: ReturnType<typeof vi.fn>;
  refreshDevices: ReturnType<typeof vi.fn>;
  setProximityUnlockEnabled: ReturnType<typeof vi.fn>;
  getProximityPairQr: ReturnType<typeof vi.fn>;
  clearProximityPairSecret: ReturnType<typeof vi.fn>;
  testAction: ReturnType<typeof vi.fn>;
} {
  let state = initialState;
  return {
    getState: vi.fn(async () => state),
    updateConfig: vi.fn(async (cfg) => {
      state = { ...state, config: cfg };
      return { ok: true, state };
    }),
    upsertRule: vi.fn(async (rule) => {
      const nextRules = [...state.config.phoneKeywordRules.filter((r) => r.id !== rule.id), rule];
      state = { ...state, config: { ...state.config, phoneKeywordRules: nextRules } };
      return { ok: true, state };
    }),
    deleteRule: vi.fn(async (ruleId) => {
      const nextRules = state.config.phoneKeywordRules.filter((r) => r.id !== ruleId);
      state = { ...state, config: { ...state.config, phoneKeywordRules: nextRules } };
      return { ok: true, state };
    }),
    refreshDevices: vi.fn(async () => ({ ok: true, state })),
    setProximityUnlockEnabled: vi.fn(async (enabled) => {
      state = { ...state, proximityUnlockEnabled: enabled };
      return { ok: true, state };
    }),
    getProximityPairQr: vi.fn(async () => {
      state = { ...state, proximityUnlockProofPaired: true };
      return {
        ok: true,
        uri: 'imcodes://proximity-pair?v=1&pc=pc_demo&k=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8&n=Demo+Mac',
        pcId: 'pc_demo',
        pcName: 'Demo Mac',
      };
    }),
    clearProximityPairSecret: vi.fn(async () => {
      state = { ...state, proximityUnlockProofPaired: false, lastUnlockBlockReason: null };
      return { ok: true, state };
    }),
    testAction: vi.fn(async () => ({
      ok: true,
      results: [{ ok: true, actionType: 'phone_gesture', detail: 'ok' }],
      state,
    })),
    onChanged: vi.fn(() => () => {}),
    onNotifySession: vi.fn(() => () => {}),
  };
}

// Dispatch native 'change' on <select> so tests stay resilient once preact/compat
// (loaded by AgentSessionPicker's createPortal) flips @testing-library/preact's isCompat flag.
function changeSelect(select: HTMLSelectElement, value: string): void {
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function collectLeafKeys(obj: Record<string, any>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectLeafKeys(v, next));
    } else {
      keys.push(next);
    }
  }
  return keys.sort();
}

describe('LocalAutomationPanel', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders nothing when bridge is absent', () => {
    const { container } = render(h(LocalAutomationPanel, { bridgeOverride: null }));
    expect(container.innerHTML).toBe('');
  });

  it('shows unavailable banner when helper binary is missing', async () => {
    const bridge = makeMockBridge(makeBaseState({ available: false, running: false, reason: 'binary_missing' }));
    render(h(LocalAutomationPanel, { bridgeOverride: bridge }));
    await waitFor(() => {
      expect(screen.getByTestId('la-unavailable-banner')).toBeTruthy();
    });
  });

  it('filters to paired-only BT devices, supports separate lock/unlock checkboxes, and validates hysteresis', async () => {
    const bridge = makeMockBridge(makeBaseState());
    render(h(LocalAutomationPanel, { bridgeOverride: bridge }));

    await waitFor(() => {
      expect(screen.getByText('Pixel Watch')).toBeTruthy();
    });
    expect(screen.queryByText('Neighbor Beacon')).toBeNull();
    expect(screen.getByText('-52 dBm')).toBeTruthy();

    fireEvent.click(screen.getByTestId('la-bt-lock-bt-paired-1'));
    fireEvent.input(screen.getByTestId('la-unlock-threshold'), {
      target: { value: String(LOCAL_AUTOMATION_DEFAULTS.btLockThresholdDbm - 5) },
    });
    await waitFor(() => {
      expect(screen.getByTestId('la-threshold-error')).toBeTruthy();
    });
    fireEvent.input(screen.getByTestId('la-unlock-threshold'), { target: { value: '-55' } });
    await waitFor(() => {
      expect(screen.queryByTestId('la-threshold-error')).toBeNull();
    });
    fireEvent.click(screen.getByText('Save settings'));
    await waitFor(() => {
      expect(bridge.updateConfig).toHaveBeenCalledTimes(1);
    });
    expect(bridge.updateConfig.mock.calls[0][0].bluetooth.lockDeviceIds).toEqual(['bt-paired-1']);
    expect(bridge.updateConfig.mock.calls[0][0].bluetooth.unlockDeviceIds).toEqual([]);
  });

  it('toggles remote desktop proximity unlock and maps elevation_declined errors', async () => {
    const bridge = makeMockBridge(makeBaseState());
    bridge.setProximityUnlockEnabled.mockResolvedValueOnce({ ok: false, error: 'elevation_declined' });
    render(h(LocalAutomationPanel, { bridgeOverride: bridge }));

    await waitFor(() => {
      expect(screen.getByTestId('la-proximity-unlock-toggle')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('la-proximity-unlock-toggle'));
    await waitFor(() => {
      expect(screen.getByText('Administrator approval was cancelled.')).toBeTruthy();
    });
  });

  it('creates custom keyword rules with ui_text default, 3s interval, and quick swipe_up/swipe_down actions', async () => {
    const bridge = makeMockBridge(makeBaseState());
    render(h(LocalAutomationPanel, { bridgeOverride: bridge }));

    await waitFor(() => {
      expect(screen.getByTestId('la-add-rule-btn')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('la-add-rule-btn'));

    const modeSelect = screen.getByTestId('la-detection-mode') as HTMLSelectElement;
    const intervalInput = screen.getByTestId('la-check-interval') as HTMLInputElement;
    expect(modeSelect.value).toBe('ui_text');
    expect(Number(intervalInput.value)).toBe(3);

    fireEvent.input(screen.getByTestId('la-rule-name'), { target: { value: 'Feed auto scroll' } });
    fireEvent.input(screen.getByTestId('la-rule-keywords'), { target: { value: 'Next item\nContinue' } });
    changeSelect(modeSelect, 'ui_text_then_ocr');
    const editor = within(screen.getByTestId('la-rule-editor'));
    fireEvent.click(editor.getByTestId('la-quick-swipe-up'));
    fireEvent.click(editor.getByTestId('la-quick-swipe-down'));
    fireEvent.click(editor.getByTestId('la-save-rule-btn'));

    await waitFor(() => {
      expect(bridge.upsertRule).toHaveBeenCalledTimes(1);
    });
    const saved = bridge.upsertRule.mock.calls[0][0];
    expect(saved.detectionMode).toBe('ui_text_then_ocr');
    expect(saved.keywords).toEqual(['Next item', 'Continue']);
    expect(saved.actions).toHaveLength(2);
    expect(saved.actions[0].gesture).toBe('swipe_up');
    expect(saved.actions[1].gesture).toBe('swipe_down');
    expect(screen.getByText(/imcodes-local-automation config get --config/)).toBeTruthy();
  });

  it('renders custom rect x/y/w/h inputs and clamps values cleanly', async () => {
    const bridge = makeMockBridge(makeBaseState());
    render(h(LocalAutomationPanel, { bridgeOverride: bridge }));

    await waitFor(() => {
      expect(screen.getByTestId('la-add-rule-btn')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('la-add-rule-btn'));
    fireEvent.input(screen.getByTestId('la-rule-keywords'), { target: { value: 'Next' } });

    const editor = within(screen.getByTestId('la-rule-editor'));
    const regionSelect = editor.getByLabelText('Scan region') as HTMLSelectElement;
    changeSelect(regionSelect, 'rect');

    await waitFor(() => {
      expect(screen.getByTestId('la-rect-inputs')).toBeTruthy();
    });
    fireEvent.input(screen.getByTestId('la-rect-x'), { target: { value: '0.25' } });
    fireEvent.input(screen.getByTestId('la-rect-y'), { target: { value: '0.5' } });
    fireEvent.input(screen.getByTestId('la-rect-w'), { target: { value: '0.9' } }); // clamped to 0.75
    fireEvent.input(screen.getByTestId('la-rect-h'), { target: { value: '0.4' } });
    fireEvent.click(screen.getByTestId('la-save-rule-btn'));

    await waitFor(() => {
      expect(bridge.upsertRule).toHaveBeenCalledTimes(1);
    });
    expect(bridge.upsertRule.mock.calls[0][0].scanRegion).toEqual({
      kind: 'rect',
      x: 0.25,
      y: 0.5,
      w: 0.75,
      h: 0.4,
    });
  });

  it('preserves unsaved draftConfig on background refresh/onChanged and syncs autoUnlockEnabled on save', async () => {
    let onChangedCb: ((s: LocalAutomationState) => void) | null = null;
    const bridge = makeMockBridge(makeBaseState({ proximityUnlockEnabled: true }));
    bridge.onChanged = vi.fn((cb) => {
      onChangedCb = cb;
      return () => {};
    });

    render(h(LocalAutomationPanel, { bridgeOverride: bridge }));
    await waitFor(() => {
      expect(screen.getByTestId('la-lock-threshold')).toBeTruthy();
    });

    // User edits lockThresholdDbm locally without saving yet
    fireEvent.input(screen.getByTestId('la-lock-threshold'), { target: { value: '-82' } });
    // Incoming device telemetry update arrives with default config (-90)
    onChangedCb?.(makeBaseState({
      proximityUnlockEnabled: true,
      bluetoothDevices: [{ id: 'bt-paired-1', name: 'Pixel Watch', paired: true, connected: true, rssi: -61 }],
    }));

    await waitFor(() => {
      expect(screen.getByText('-61 dBm')).toBeTruthy();
    });
    expect((screen.getByTestId('la-lock-threshold') as HTMLInputElement).value).toBe('-82');

    // Saving preserves proximityUnlockEnabled -> bluetooth.autoUnlockEnabled: true
    fireEvent.click(screen.getByText('Save settings'));
    await waitFor(() => {
      expect(bridge.updateConfig).toHaveBeenCalledTimes(1);
    });
    expect(bridge.updateConfig.mock.calls[0][0].bluetooth.lockThresholdDbm).toBe(-82);
    expect(bridge.updateConfig.mock.calls[0][0].bluetooth.autoUnlockEnabled).toBe(true);
  });

  it('maintains 7-locale parity and zero forbidden terminology', () => {
    const locales = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'];
    const localesDir = path.resolve(__dirname, '../../src/i18n/locales');
    const enKeys = collectLeafKeys(enJson.local_automation);
    const forbidden = new RegExp(['\\u5e7f\\u544a', 'skip.?a' + 'd', 'ad_' + 'badge'].join('|'), 'i');

    for (const locale of locales) {
      const data = JSON.parse(readFileSync(path.join(localesDir, `${locale}.json`), 'utf8')) as Record<string, any>;
      expect(typeof data.settings?.tab_automation, `${locale} missing settings.tab_automation`).toBe('string');
      expect(data.settings.tab_automation).not.toMatch(forbidden);
      expect(collectLeafKeys(data.local_automation), `${locale} local_automation key mismatch`).toEqual(enKeys);
      expect(JSON.stringify(data.local_automation), `${locale} forbidden term`).not.toMatch(forbidden);
    }
  });

  it('wires requireDeviceUnlocked toggle, offline pairing QR generation, and blocked banner', async () => {
    const bridge = makeMockBridge(makeBaseState({
      lastUnlockBlockReason: 'phone_locked',
      lastUnlockBlockDetail: 'unlock_blocked_phone_locked',
    }));
    render(h(LocalAutomationPanel, { bridgeOverride: bridge }));

    await waitFor(() => {
      expect(screen.getByTestId('la-require-device-unlocked-toggle')).toBeTruthy();
    });
    expect(screen.getByTestId('la-unlock-blocked-banner').textContent).toContain('currently locked');

    fireEvent.click(screen.getByTestId('la-require-device-unlocked-toggle'));
    await waitFor(() => {
      expect(bridge.updateConfig).toHaveBeenCalledTimes(1);
    });
    expect(bridge.updateConfig.mock.calls[0][0].bluetooth.requireDeviceUnlocked).toBe(true);
    fireEvent.click(screen.getByText('Save settings'));
    await waitFor(() => {
      expect(bridge.updateConfig).toHaveBeenCalledTimes(2);
    });
    expect(bridge.updateConfig.mock.calls[1][0].bluetooth.requireDeviceUnlocked).toBe(true);

    fireEvent.click(screen.getByTestId('la-generate-pair-qr-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('la-pair-qr-box')).toBeTruthy();
    });
    expect(bridge.getProximityPairQr).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('la-pair-qr-box').querySelector('svg path')?.getAttribute('d')).toBeTruthy();

    fireEvent.click(screen.getByTestId('la-clear-pair-secret-btn'));
    await waitFor(() => {
      expect(bridge.clearProximityPairSecret).toHaveBeenCalledTimes(1);
    });
  });

  it('defaults iOS rules to ocr without ui_text, surfaces usb_required_for_touch, and renders ruleStatuses', async () => {
    const config = createDefaultLocalAutomationConfig();
    config.phoneKeywordRules = [
      {
        id: 'rule-ios-err',
        name: 'iOS scroll',
        enabled: true,
        devicePlatform: 'ios',
        deviceId: 'UDID-WIFI',
        detectionMode: 'ui_text',
        checkIntervalSec: 3,
        cooldownSec: 3,
        pauseWhenPcLocked: true,
        scanRegion: { kind: 'full' },
        matchMode: 'any',
        keywords: ['next'],
        excludeKeywords: [],
        actions: [],
      },
      {
        id: 'rule-ios-ok',
        name: 'iOS active',
        enabled: true,
        devicePlatform: 'ios',
        deviceId: 'UDID-USB',
        detectionMode: 'ocr',
        checkIntervalSec: 3,
        cooldownSec: 3,
        pauseWhenPcLocked: true,
        scanRegion: { kind: 'full' },
        matchMode: 'any',
        keywords: ['continue'],
        excludeKeywords: [],
        actions: [],
      },
    ];
    const bridge = makeMockBridge(makeBaseState({
      config,
      phoneDevices: [
        {
          id: 'UDID-USB',
          platform: 'ios',
          name: 'iPhone 12 Pro',
          connected: true,
          status: 'coredevice_ready',
          capabilities: ['lock', 'ocr', 'coredevice_screenshot', 'coredevice_hid', 'swipe', 'tap'],
        },
        {
          id: 'UDID-WIFI',
          platform: 'ios',
          name: 'iPhone 16',
          connected: false,
          status: 'usb_required_for_touch',
          capabilities: ['usb_required_for_touch'],
        },
      ],
      ruleStatuses: [
        { ruleId: 'rule-ios-err', lastError: 'usb_required_for_touch' },
        { ruleId: 'rule-ios-ok', lastTriggeredAtMs: 1700000000000, lastActionOk: true },
      ],
    }));

    render(h(LocalAutomationPanel, { bridgeOverride: bridge }));

    await waitFor(() => {
      expect(screen.getByTestId('la-rule-error-rule-ios-err').textContent).toContain('usb_required_for_touch');
    });
    expect(screen.getByTestId('la-rule-triggered-rule-ios-ok')).toBeTruthy();
    expect(screen.getByText(/CoreDevice ready/)).toBeTruthy();
    expect(screen.getByText(/USB required/)).toBeTruthy();

    // New rule targeting USB iOS without ui_text defaults to OCR
    fireEvent.click(screen.getByTestId('la-add-rule-btn'));
    const modeSelect = screen.getByTestId('la-detection-mode') as HTMLSelectElement;
    expect(modeSelect.value).toBe('ocr');

    // Switching back to ui_text shows the OCR auto-fallback hint
    changeSelect(modeSelect, 'ui_text');
    await waitFor(() => {
      expect(screen.getByTestId('la-ios-ocr-fallback-hint')).toBeTruthy();
    });
  });

  it('expands live text recognition inspector with orientation, source, bbox, highlight, and truncation notice', async () => {
    const config = createDefaultLocalAutomationConfig();
    config.phoneKeywordRules = [
      {
        id: 'rule-dbg',
        name: 'Inspector rule',
        enabled: true,
        devicePlatform: 'ios',
        deviceId: 'UDID-USB',
        detectionMode: 'ocr',
        checkIntervalSec: 3,
        cooldownSec: 3,
        pauseWhenPcLocked: true,
        scanRegion: { kind: 'full' },
        matchMode: 'any',
        keywords: ['Continue'],
        excludeKeywords: [],
        actions: [],
      },
    ];
    const bridge = makeMockBridge(makeBaseState({
      config,
      ruleStatuses: [
        {
          ruleId: 'rule-dbg',
          lastScanAtMs: 1700000005000,
          lastSource: 'ocr',
          lastOrientation: 'landscape_left',
          lastScanTotalHits: 45,
          lastActionOk: true,
          lastActionDetail: 'gesture_executed:SwipeUp',
          lastRecognizedTexts: [
            { text: 'Continue now', bbox: [0.1, 0.2, 0.3, 0.05], confidence: 0.99, matched: true },
            { text: 'Menu', bbox: [0.8, 0.05, 0.1, 0.04], confidence: 0.9, matched: false },
          ],
        },
      ],
    }));

    render(h(LocalAutomationPanel, { bridgeOverride: bridge }));

    await waitFor(() => {
      expect(screen.getByTestId('la-inspector-toggle-rule-dbg')).toBeTruthy();
    });
    // Default collapsed
    expect(screen.queryByTestId('la-inspector-body-rule-dbg')).toBeNull();

    // Expand
    fireEvent.click(screen.getByTestId('la-inspector-toggle-rule-dbg'));
    const body = await waitFor(() => screen.getByTestId('la-inspector-body-rule-dbg'));
    expect(body.textContent).toContain('OCR');
    expect(body.textContent).toContain('Landscape (left)');
    expect(body.textContent).toContain('Hits: 45');
    expect(body.textContent).toContain('Showing first 2 of 45');
    expect(body.textContent).toContain('Continue now');
    expect(body.textContent).toContain('[0.10, 0.20, 0.30, 0.05]');
    expect(body.textContent).toContain('gesture_executed:SwipeUp');
    const matchedItems = body.querySelectorAll('.la-inspector-item.is-matched');
    expect(matchedItems).toHaveLength(1);
    expect(matchedItems[0].textContent).toContain('Continue now');
  });

  it('keeps dark/light visual styling, accessible pill switches, signal bars, QR quiet-zone frame, and responsive rules intact', async () => {
    const darkCss = readFileSync(path.resolve(__dirname, '../../src/styles/22-local-automation.css'), 'utf8');
    const lightCss = readFileSync(path.resolve(__dirname, '../../src/styles/light/13-local-automation.css'), 'utf8');
    expect(darkCss).toContain('.la-switch-label input[type="checkbox"]');
    expect(darkCss).toContain('.la-pair-qr-frame');
    expect(darkCss).toContain('container-name: la-table');
    expect(darkCss).toContain('container-name: la-pair');
    expect(darkCss).toContain('@container la-table (max-width: 540px)');
    expect(darkCss).toContain('@container la-pair (max-width: 660px)');
    expect(darkCss).toContain('@container la-pair (max-width: 420px)');
    expect(darkCss).toContain('@container la-panel (max-width: 540px)');
    expect(darkCss).toContain('@media (max-width: 640px)');
    expect(darkCss).toMatch(/\.la-pair-controls\s+\.settings-btn-secondary\s*\{[^}]*max-width:\s*100%/s);
    expect(darkCss).not.toMatch(/\.la-rule-card:hover\s*\{\s*border-color:/);
    // Long diagnostic wrapping & WCAG AA contrast guards
    expect(darkCss).toMatch(/\.la-inspector-alert\s*\{[^}]*overflow-wrap:\s*anywhere/s);
    expect(darkCss).toMatch(/\.la-pill\.is-err\s*\{[^}]*white-space:\s*normal/s);
    expect(darkCss).toMatch(/\.la-pill\.is-warn\s*\{[^}]*white-space:\s*normal/s);
    expect(darkCss).toMatch(/\.la-inspector-empty\s*\{[^}]*color:\s*#94a3b8/s);
    expect(lightCss).toContain('html[data-theme="light"] .la-card');
    expect(lightCss).toContain('html[data-theme="light"] .la-inspector-body');
    expect(lightCss).toContain('html[data-theme="light"] .la-pair-qr-frame');
    expect(lightCss).toMatch(/\.la-inspector-empty\s*\{[^}]*color:\s*#475569/s);
    expect(lightCss).not.toMatch(/\.la-rule-card:hover\s*\{\s*border-color:/);

    const bridge = makeMockBridge(makeBaseState());
    const { container } = render(h(LocalAutomationPanel, { bridgeOverride: bridge }));
    await waitFor(() => {
      expect(screen.getByText('Pixel Watch')).toBeTruthy();
    });
    expect(container.querySelectorAll('.la-signal-bars .la-signal-bar.is-on')).toHaveLength(4);
    expect(container.querySelector('.la-switch-label input[type="checkbox"]')).toBeTruthy();
    fireEvent.click(screen.getByTestId('la-generate-pair-qr-btn'));
    await waitFor(() => {
      expect(container.querySelector('.la-pair-qr-frame svg')).toBeTruthy();
    });
  });

  it('renders live proximity diagnostics, unauthorized BT settings jump, and test unlock button', async () => {
    const openBluetoothSettings = vi.fn(async () => ({ ok: true }));
    const testAction = vi.fn(async () => ({
      ok: true as const,
      results: [{ index: 0, actionType: 'unlock_pc', ok: true, detail: 'ok' }],
    }));
    const state = makeBaseState({
      proximityUnlockProofPaired: true,
      proximityStatus: {
        pcLocked: true,
        bleState: 'unauthorized',
        bleError: 'bluetooth_permission_denied',
        bleCompanionSeen: true,
        bleCompanionRssi: -51,
        bleCompanionLastSeenMs: 1_700_000_000_000,
        bleCompanionVerified: true,
        bleCompanionName: 'iPhone 16 BLE',
        armedForLock: true,
        weakStreak: 1,
        weakThresholdCount: 3,
        nearStreak: 1,
        nearThresholdCount: 2,
        cooldownRemainingSec: 12,
        devices: [
          {
            id: '08:c7:b5:41:69:72',
            name: 'iPhone 16',
            source: 'classic',
            connected: false,
            rssi: null,
            verdict: 'lost',
            inLockList: true,
            inUnlockList: true,
          },
        ],
        lastEvent: {
          kind: 'unlock_blocked',
          atMs: 1_700_000_001_000,
          ok: false,
          detail: 'unlock_blocked_phone_locked',
        },
      },
    });
    const bridge = { ...makeMockBridge(state), openBluetoothSettings, testAction };
    render(h(LocalAutomationPanel, { bridgeOverride: bridge }));

    await waitFor(() => {
      expect(screen.getByTestId('la-proximity-inspector')).toBeTruthy();
    });
    expect(screen.getByTestId('la-prox-ble-state').textContent).toContain('BLE Unauthorized');
    expect(screen.getByTestId('la-prox-ble-error').textContent).toContain('bluetooth_permission_denied');
    expect(screen.getByTestId('la-prox-cooldown').textContent).toContain('12s');
    expect(screen.getByTestId('la-prox-last-event').textContent).toContain('unlock_blocked_phone_locked');
    expect(screen.getByTestId('la-prox-ble-card').textContent).toContain('-51 dBm');
    expect(screen.getByTestId('la-prox-ble-card').textContent).toContain('HMAC Verified');

    fireEvent.click(screen.getByTestId('la-open-bt-settings-btn'));
    await waitFor(() => expect(openBluetoothSettings).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByTestId('la-test-unlock-btn'));
    await waitFor(() => expect(testAction).toHaveBeenCalledWith([{ type: 'unlock_pc' }]));
  });

  it('persists requireDeviceUnlocked and bluetooth.enabled toggles immediately across unmount/remount and rolls back on failure', async () => {
    let persistedConfig = makeBaseState().config;
    let shouldFail = false;
    const updateConfig = vi.fn(async (cfg: typeof persistedConfig) => {
      if (shouldFail) {
        return { ok: false as const, error: 'disk_full' };
      }
      persistedConfig = cfg;
      return { ok: true as const, state: makeBaseState({ config: persistedConfig }) };
    });
    const bridge = {
      ...makeMockBridge(makeBaseState()),
      getState: vi.fn(async () => makeBaseState({ config: persistedConfig })),
      updateConfig,
    };

    const first = render(h(LocalAutomationPanel, { bridgeOverride: bridge }));
    await waitFor(() => {
      expect(screen.getByTestId('la-require-device-unlocked-toggle')).toBeTruthy();
    });

    // Toggle both switches WITHOUT clicking Save.
    fireEvent.click(screen.getByTestId('la-require-device-unlocked-toggle'));
    await waitFor(() => expect(persistedConfig.bluetooth.requireDeviceUnlocked).toBe(true));
    fireEvent.click(screen.getByTestId('la-bt-enabled-toggle'));
    await waitFor(() => expect(persistedConfig.bluetooth.enabled).toBe(true));
    first.unmount();

    // Remount: both switches MUST remain ON from persisted state.
    render(h(LocalAutomationPanel, { bridgeOverride: bridge }));
    await waitFor(() => {
      expect((screen.getByTestId('la-require-device-unlocked-toggle') as HTMLInputElement).checked).toBe(true);
      expect((screen.getByTestId('la-bt-enabled-toggle') as HTMLInputElement).checked).toBe(true);
    });

    // Failure rollback: turning off when updateConfig fails must revert back to true and show error.
    shouldFail = true;
    fireEvent.click(screen.getByTestId('la-require-device-unlocked-toggle'));
    await waitFor(() => {
      expect(screen.getByText('disk_full')).toBeTruthy();
    });
    expect((screen.getByTestId('la-require-device-unlocked-toggle') as HTMLInputElement).checked).toBe(true);
  });

  it('serializes interleaved instant toggle writes, preserves unrelated drafts, and rolls back only the failed field', async () => {
    let persistedConfig = makeBaseState().config;
    const calls: Array<{
      cfg: typeof persistedConfig;
      resolve: (res: { ok: true; state: LocalAutomationState } | { ok: false; error: string }) => void;
    }> = [];
    const updateConfig = vi.fn((cfg: typeof persistedConfig) => (
      new Promise<{ ok: true; state: LocalAutomationState } | { ok: false; error: string }>((resolve) => {
        calls.push({ cfg, resolve });
      })
    ));
    const bridge = {
      ...makeMockBridge(makeBaseState()),
      getState: vi.fn(async () => makeBaseState({ config: persistedConfig })),
      updateConfig,
    };

    render(h(LocalAutomationPanel, { bridgeOverride: bridge }));
    await waitFor(() => {
      expect(screen.getByTestId('la-require-device-unlocked-toggle')).toBeTruthy();
    });

    // Make an unrelated dirty draft edit to lockThresholdDbm (-70).
    const lockThresholdInput = screen.getByTestId('la-lock-threshold') as HTMLInputElement;
    fireEvent.input(lockThresholdInput, { target: { value: '-70' } });
    expect(lockThresholdInput.value).toBe('-70');

    // Click both toggles back-to-back before IPC #1 resolves.
    fireEvent.click(screen.getByTestId('la-require-device-unlocked-toggle'));
    fireEvent.click(screen.getByTestId('la-bt-enabled-toggle'));
    await waitFor(() => expect(calls).toHaveLength(1));
    // Strict serialization: second IPC must wait for the first to settle.
    expect(calls[0].cfg.bluetooth.requireDeviceUnlocked).toBe(true);
    expect(calls[0].cfg.bluetooth.enabled).toBe(false);
    expect(calls[0].cfg.bluetooth.lockThresholdDbm).toBe(LOCAL_AUTOMATION_DEFAULTS.btLockThresholdDbm);

    // Resolve IPC #1 -> IPC #2 fires merged onto confirmed config (keeps requireDeviceUnlocked: true!).
    persistedConfig = calls[0].cfg;
    calls[0].resolve({ ok: true, state: makeBaseState({ config: persistedConfig }) });
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].cfg.bluetooth.requireDeviceUnlocked).toBe(true);
    expect(calls[1].cfg.bluetooth.enabled).toBe(true);
    expect(calls[1].cfg.bluetooth.lockThresholdDbm).toBe(LOCAL_AUTOMATION_DEFAULTS.btLockThresholdDbm);

    // Resolve IPC #2 -> both toggles stay checked AND unrelated dirty draft (-70) is preserved.
    persistedConfig = calls[1].cfg;
    calls[1].resolve({ ok: true, state: makeBaseState({ config: persistedConfig }) });
    await waitFor(() => {
      expect((screen.getByTestId('la-require-device-unlocked-toggle') as HTMLInputElement).checked).toBe(true);
      expect((screen.getByTestId('la-bt-enabled-toggle') as HTMLInputElement).checked).toBe(true);
      expect((screen.getByTestId('la-lock-threshold') as HTMLInputElement).value).toBe('-70');
    });

    // Fail toggling requireDeviceUnlocked off -> reverts ONLY requireDeviceUnlocked, keeps enabled=true and -70 draft.
    fireEvent.click(screen.getByTestId('la-require-device-unlocked-toggle'));
    await waitFor(() => expect(calls).toHaveLength(3));
    calls[2].resolve({ ok: false, error: 'write_denied' });
    await waitFor(() => {
      expect(screen.getByText('write_denied')).toBeTruthy();
    });
    expect((screen.getByTestId('la-require-device-unlocked-toggle') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('la-bt-enabled-toggle') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('la-lock-threshold') as HTMLInputElement).value).toBe('-70');
  });

  it('serializes full Save, instant toggles, and proximity unlock toggle without overwriting saved values', async () => {
    let persistedConfig = makeBaseState().config;
    const updateCalls: Array<{
      cfg: typeof persistedConfig;
      resolve: (res: { ok: true; state: LocalAutomationState } | { ok: false; error: string }) => void;
    }> = [];
    const proxCalls: Array<{
      enabled: boolean;
      resolve: (res: { ok: true; state: LocalAutomationState }) => void;
    }> = [];
    const updateConfig = vi.fn((cfg: typeof persistedConfig) => (
      new Promise<{ ok: true; state: LocalAutomationState } | { ok: false; error: string }>((resolve) => {
        updateCalls.push({ cfg, resolve });
      })
    ));
    const setProximityUnlockEnabled = vi.fn((enabled: boolean) => (
      new Promise<{ ok: true; state: LocalAutomationState }>((resolve) => {
        proxCalls.push({ enabled, resolve });
      })
    ));
    const bridge = {
      ...makeMockBridge(makeBaseState()),
      getState: vi.fn(async () => makeBaseState({ config: persistedConfig })),
      updateConfig,
      setProximityUnlockEnabled,
    };

    render(h(LocalAutomationPanel, { bridgeOverride: bridge }));
    await waitFor(() => {
      expect(screen.getByTestId('la-lock-threshold')).toBeTruthy();
    });

    // 1. Edit threshold to -70 and click Save (IPC #1 pending), then immediately click requireDeviceUnlocked.
    fireEvent.input(screen.getByTestId('la-lock-threshold'), { target: { value: '-70' } });
    fireEvent.click(screen.getByText('Save settings'));
    fireEvent.click(screen.getByTestId('la-require-device-unlocked-toggle'));
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    expect(updateCalls[0].cfg.bluetooth.lockThresholdDbm).toBe(-70);

    // Resolve Save -> instant toggle runs on top of confirmed -70 config (never reverts to default -90!).
    persistedConfig = updateCalls[0].cfg;
    updateCalls[0].resolve({ ok: true, state: makeBaseState({ config: persistedConfig }) });
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[1].cfg.bluetooth.lockThresholdDbm).toBe(-70);
    expect(updateCalls[1].cfg.bluetooth.requireDeviceUnlocked).toBe(true);

    // Queue proximity unlock toggle=true and bt.enabled=true behind IPC #2.
    fireEvent.click(screen.getByTestId('la-proximity-unlock-toggle'));
    fireEvent.click(screen.getByTestId('la-bt-enabled-toggle'));
    expect(proxCalls).toHaveLength(0);
    expect(updateCalls).toHaveLength(2);

    // Resolve IPC #2 -> proximity unlock runs next.
    persistedConfig = updateCalls[1].cfg;
    updateCalls[1].resolve({ ok: true, state: makeBaseState({ config: persistedConfig }) });
    await waitFor(() => expect(proxCalls).toHaveLength(1));
    expect(proxCalls[0].enabled).toBe(true);

    // Resolve proximity unlock with proximityUnlockEnabled=true -> bt.enabled MUST read live true (not stale false!).
    persistedConfig = {
      ...persistedConfig,
      bluetooth: { ...persistedConfig.bluetooth, autoUnlockEnabled: true },
    };
    proxCalls[0].resolve({
      ok: true,
      state: makeBaseState({ config: persistedConfig, proximityUnlockEnabled: true }),
    });
    await waitFor(() => expect(updateCalls).toHaveLength(3));
    expect(updateCalls[2].cfg.bluetooth.lockThresholdDbm).toBe(-70);
    expect(updateCalls[2].cfg.bluetooth.requireDeviceUnlocked).toBe(true);
    expect(updateCalls[2].cfg.bluetooth.autoUnlockEnabled).toBe(true);
    expect(updateCalls[2].cfg.bluetooth.enabled).toBe(true);
  });

  it('does not re-write a failed instant toggle when a queued full Save runs after auth wait', async () => {
    let persistedConfig = makeBaseState().config;
    const updateCalls: Array<{
      cfg: typeof persistedConfig;
      resolve: (res: { ok: true; state: LocalAutomationState } | { ok: false; error: string }) => void;
    }> = [];
    const proxCalls: Array<{
      enabled: boolean;
      resolve: (res: { ok: true; state: LocalAutomationState }) => void;
    }> = [];
    const bridge = {
      ...makeMockBridge(makeBaseState()),
      getState: vi.fn(async () => makeBaseState({ config: persistedConfig })),
      updateConfig: vi.fn((cfg: typeof persistedConfig) => (
        new Promise<{ ok: true; state: LocalAutomationState } | { ok: false; error: string }>((resolve) => {
          updateCalls.push({ cfg, resolve });
        })
      )),
      setProximityUnlockEnabled: vi.fn((enabled: boolean) => (
        new Promise<{ ok: true; state: LocalAutomationState }>((resolve) => {
          proxCalls.push({ enabled, resolve });
        })
      )),
    };

    render(h(LocalAutomationPanel, { bridgeOverride: bridge }));
    await waitFor(() => {
      expect(screen.getByTestId('la-require-device-unlocked-toggle')).toBeTruthy();
    });

    // 1. Start proximity unlock OS authorization (pending IPC #1).
    fireEvent.click(screen.getByTestId('la-proximity-unlock-toggle'));
    await waitFor(() => expect(proxCalls).toHaveLength(1));

    // 2. While auth is waiting, toggle requireDeviceUnlocked (optimistic visual true) and click Save.
    fireEvent.click(screen.getByTestId('la-require-device-unlocked-toggle'));
    expect((screen.getByTestId('la-require-device-unlocked-toggle') as HTMLInputElement).checked).toBe(true);
    fireEvent.input(screen.getByTestId('la-lock-threshold'), { target: { value: '-70' } });
    fireEvent.click(screen.getByText('Save settings'));
    expect(updateCalls).toHaveLength(0);

    // 3. Resolve auth with proximityUnlockEnabled=true -> instant toggle runs next.
    persistedConfig = {
      ...persistedConfig,
      bluetooth: { ...persistedConfig.bluetooth, autoUnlockEnabled: true },
    };
    proxCalls[0].resolve({
      ok: true,
      state: makeBaseState({ config: persistedConfig, proximityUnlockEnabled: true }),
    });
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    expect(updateCalls[0].cfg.bluetooth.requireDeviceUnlocked).toBe(true);
    expect(updateCalls[0].cfg.bluetooth.autoUnlockEnabled).toBe(true);

    // 4. Fail the instant toggle -> checkbox MUST roll back to false, and the queued Save
    //    MUST submit requireDeviceUnlocked=false (never re-writing the failed optimistic true!).
    updateCalls[0].resolve({ ok: false, error: 'disk_write_failed' });
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect((screen.getByTestId('la-require-device-unlocked-toggle') as HTMLInputElement).checked).toBe(false);
    expect(updateCalls[1].cfg.bluetooth.lockThresholdDbm).toBe(-70);
    expect(updateCalls[1].cfg.bluetooth.autoUnlockEnabled).toBe(true);
    expect(updateCalls[1].cfg.bluetooth.requireDeviceUnlocked).toBe(false);

    persistedConfig = updateCalls[1].cfg;
    updateCalls[1].resolve({
      ok: true,
      state: makeBaseState({ config: persistedConfig, proximityUnlockEnabled: true }),
    });
    await waitFor(() => {
      expect((screen.getByTestId('la-require-device-unlocked-toggle') as HTMLInputElement).checked).toBe(false);
      expect((screen.getByTestId('la-lock-threshold') as HTMLInputElement).value).toBe('-70');
    });
  });

  it('keeps the serial config queue and confirmed snapshot intact across unmount and remount', async () => {
    let persistedConfig = makeBaseState().config;
    const updateCalls: Array<{
      cfg: typeof persistedConfig;
      resolve: (res: { ok: true; state: LocalAutomationState } | { ok: false; error: string }) => void;
    }> = [];
    const bridge = {
      ...makeMockBridge(makeBaseState()),
      getState: vi.fn(async () => makeBaseState({ config: persistedConfig })),
      updateConfig: vi.fn((cfg: typeof persistedConfig) => (
        new Promise<{ ok: true; state: LocalAutomationState } | { ok: false; error: string }>((resolve) => {
          updateCalls.push({ cfg, resolve });
        })
      )),
    };

    const first = render(h(LocalAutomationPanel, { bridgeOverride: bridge }));
    await waitFor(() => {
      expect(screen.getByTestId('la-require-device-unlocked-toggle')).toBeTruthy();
    });

    // Start IPC #1 on panel #1 and unmount before it settles.
    fireEvent.click(screen.getByTestId('la-require-device-unlocked-toggle'));
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    expect(updateCalls[0].cfg.bluetooth.requireDeviceUnlocked).toBe(true);
    first.unmount();

    // Remount panel #2 against the same bridge while IPC #1 is still pending (getState returns stale false).
    render(h(LocalAutomationPanel, { bridgeOverride: bridge }));
    await waitFor(() => {
      expect(screen.getByTestId('la-bt-enabled-toggle')).toBeTruthy();
    });

    // Clicking bt.enabled on panel #2 MUST wait behind IPC #1 (never launch a second concurrent queue).
    fireEvent.click(screen.getByTestId('la-bt-enabled-toggle'));
    expect(updateCalls).toHaveLength(1);

    // Resolve IPC #1 -> IPC #2 MUST read the confirmed requireDeviceUnlocked=true from IPC #1!
    persistedConfig = updateCalls[0].cfg;
    updateCalls[0].resolve({ ok: true, state: makeBaseState({ config: persistedConfig }) });
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[1].cfg.bluetooth.requireDeviceUnlocked).toBe(true);
    expect(updateCalls[1].cfg.bluetooth.enabled).toBe(true);

    persistedConfig = updateCalls[1].cfg;
    updateCalls[1].resolve({ ok: true, state: makeBaseState({ config: persistedConfig }) });
    await waitFor(() => {
      expect((screen.getByTestId('la-require-device-unlocked-toggle') as HTMLInputElement).checked).toBe(true);
      expect((screen.getByTestId('la-bt-enabled-toggle') as HTMLInputElement).checked).toBe(true);
    });
  });

  it('preserves saved phone keyword rule when a Bluetooth toggle interleaves with delayed upsertRule', async () => {
    let persistedConfig = makeBaseState().config;
    const ruleCalls: Array<{
      rule: LocalAutomationConfig['phoneKeywordRules'][number];
      resolve: (res: { ok: true; state: LocalAutomationState }) => void;
    }> = [];
    const updateCalls: Array<{
      cfg: LocalAutomationConfig;
      resolve: (res: { ok: true; state: LocalAutomationState }) => void;
    }> = [];
    const bridge = {
      ...makeMockBridge(makeBaseState()),
      getState: vi.fn(async () => makeBaseState({ config: persistedConfig })),
      upsertRule: vi.fn((rule: LocalAutomationConfig['phoneKeywordRules'][number]) => (
        new Promise<{ ok: true; state: LocalAutomationState }>((resolve) => {
          ruleCalls.push({ rule, resolve });
        })
      )),
      updateConfig: vi.fn((cfg: LocalAutomationConfig) => (
        new Promise<{ ok: true; state: LocalAutomationState }>((resolve) => {
          updateCalls.push({ cfg, resolve });
        })
      )),
    };

    render(h(LocalAutomationPanel, { bridgeOverride: bridge }));
    await waitFor(() => {
      expect(screen.getByTestId('la-bt-enabled-toggle')).toBeTruthy();
    });

    // Open new rule editor, fill keyword, click Save rule (IPC #1 pending).
    fireEvent.click(screen.getByTestId('la-add-rule-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('la-rule-keywords')).toBeTruthy();
    });
    fireEvent.input(screen.getByTestId('la-rule-keywords'), { target: { value: 'hello' } });
    fireEvent.click(screen.getByTestId('la-save-rule-btn'));
    await waitFor(() => expect(ruleCalls).toHaveLength(1));

    // Toggle Bluetooth enabled while rule save is still in flight -> must queue behind rule save.
    fireEvent.click(screen.getByTestId('la-bt-enabled-toggle'));
    expect(updateCalls).toHaveLength(0);

    // Resolve rule save -> Bluetooth toggle runs next and MUST keep the newly saved rule!
    persistedConfig = {
      ...persistedConfig,
      phoneKeywordRules: [ruleCalls[0].rule],
    };
    ruleCalls[0].resolve({ ok: true, state: makeBaseState({ config: persistedConfig }) });
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    expect(updateCalls[0].cfg.bluetooth.enabled).toBe(true);
    expect(updateCalls[0].cfg.phoneKeywordRules.map((r) => r.id)).toEqual([ruleCalls[0].rule.id]);

    persistedConfig = updateCalls[0].cfg;
    updateCalls[0].resolve({ ok: true, state: makeBaseState({ config: persistedConfig }) });
    await waitFor(() => {
      expect((screen.getByTestId('la-bt-enabled-toggle') as HTMLInputElement).checked).toBe(true);
    });
  });

  it('blocks cold-start toggles until initial state loads so existing rules, devices, thresholds, and autoUnlockEnabled survive', async () => {
    let resolveInitialState!: (st: LocalAutomationState) => void;
    const existingCfg = createDefaultLocalAutomationConfig();
    existingCfg.bluetooth.lockDeviceIds = ['08:c7:b5:41:69:72'];
    existingCfg.bluetooth.lockThresholdDbm = -72;
    existingCfg.bluetooth.autoUnlockEnabled = true;
    existingCfg.phoneKeywordRules = [{
      id: 'rule-existing-1',
      name: 'Existing rule',
      enabled: true,
      devicePlatform: 'android',
      deviceId: 'phone-1',
      keywords: ['ok'],
      excludeKeywords: [],
      matchMode: 'contains',
      detectionMode: 'ui_text',
      scanRegion: 'full',
      checkIntervalSec: 3,
      cooldownSec: 5,
      pauseWhenPcLocked: true,
      actions: [],
    }];
    const bridge = {
      ...makeMockBridge(makeBaseState({ config: existingCfg, proximityUnlockEnabled: true })),
      getState: vi.fn(() => new Promise<LocalAutomationState>((resolve) => {
        resolveInitialState = resolve;
      })),
    };

    render(h(LocalAutomationPanel, { bridgeOverride: bridge }));

    // Before initial getState resolves, instant toggles and Save MUST stay disabled and ignore clicks.
    const btToggle = screen.getByTestId('la-bt-enabled-toggle') as HTMLInputElement;
    const reqToggle = screen.getByTestId('la-require-device-unlocked-toggle') as HTMLInputElement;
    const proxToggle = screen.getByTestId('la-proximity-unlock-toggle') as HTMLInputElement;
    expect(btToggle.disabled).toBe(true);
    expect(reqToggle.disabled).toBe(true);
    expect(proxToggle.disabled).toBe(true);
    fireEvent.click(btToggle);
    fireEvent.click(reqToggle);
    fireEvent.click(screen.getByText('Save settings'));
    expect(bridge.updateConfig).not.toHaveBeenCalled();

    // Once real state loads, toggling bt.enabled preserves rules, allowlist, thresholds, and autoUnlockEnabled.
    resolveInitialState(makeBaseState({ config: existingCfg, proximityUnlockEnabled: true }));
    await waitFor(() => {
      expect((screen.getByTestId('la-bt-enabled-toggle') as HTMLInputElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByTestId('la-bt-enabled-toggle'));
    await waitFor(() => {
      expect(bridge.updateConfig).toHaveBeenCalledTimes(1);
    });
    const sent = bridge.updateConfig.mock.calls[0][0];
    expect(sent.bluetooth.enabled).toBe(true);
    expect(sent.bluetooth.lockDeviceIds).toEqual(['08:c7:b5:41:69:72']);
    expect(sent.bluetooth.lockThresholdDbm).toBe(-72);
    expect(sent.bluetooth.autoUnlockEnabled).toBe(true);
    expect(sent.phoneKeywordRules.map((r: { id: string }) => r.id)).toEqual(['rule-existing-1']);
  });
});
