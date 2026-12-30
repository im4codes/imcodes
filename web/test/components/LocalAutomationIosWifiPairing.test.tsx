/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { h } from 'preact';
import { render, fireEvent, screen, waitFor, cleanup } from '@testing-library/preact';
import { LocalAutomationPanel } from '../../src/components/LocalAutomationPanel.js';
import type { PcAppLocalAutomationBridge } from '../../src/native-platform.js';
import {
  createDefaultLocalAutomationConfig,
  type LocalAutomationState,
} from '@shared/local-automation.js';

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
  return {
    available: true,
    running: true,
    reason: null,
    helperPath: '/usr/local/bin/imcodes-local-automation',
    configPath: '/tmp/local-automation.json',
    config: createDefaultLocalAutomationConfig(),
    pcLocked: false,
    bluetoothDevices: [],
    phoneDevices: [],
    iosWifiPairing: null,
    proximityUnlockEnabled: false,
    proximityUnlock: {
      supported: true,
      enabled: false,
      autoUnlockConfigured: true,
      edgeReachable: true,
    },
    proximityUnlockProofPaired: false,
    lastUnlockBlockReason: null,
    lastUnlockBlockDetail: null,
    lastError: null,
    ...overrides,
  };
}

function makeMockBridge(initialState: LocalAutomationState, withPair = true) {
  let state = initialState;
  const listeners = new Set<(s: LocalAutomationState) => void>();
  const bridge: PcAppLocalAutomationBridge = {
    getState: vi.fn(async () => state),
    updateConfig: vi.fn(async (config) => {
      state = { ...state, config };
      return { ok: true, state };
    }),
    upsertRule: vi.fn(async () => ({ ok: true, state })),
    deleteRule: vi.fn(async () => ({ ok: true, state })),
    refreshDevices: vi.fn(async () => ({ ok: true, state })),
    setProximityUnlockEnabled: vi.fn(async () => ({ ok: true, state })),
    testAction: vi.fn(async () => ({ ok: true, results: [], state })),
    ...(withPair
      ? {
          pairIosWifi: vi.fn(async () => ({ ok: true, state })),
        }
      : {}),
    onChanged: vi.fn((cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    }),
  };
  return {
    bridge,
    emitState: (next: LocalAutomationState) => {
      state = next;
      for (const cb of listeners) cb(next);
    },
  };
}

describe('LocalAutomationPanel iOS pure Wi-Fi pairing UI', () => {
  beforeEach(() => {
    cleanup();
  });

  it('renders wifi_pairing_required badge, triggers auto/usb/wireless pairing, shows PIN, disables buttons, and updates on paired', async () => {
    const baseState = makeBaseState({
      phoneDevices: [
        {
          id: 'UDID-WIFI-16',
          platform: 'ios',
          name: 'iPhone 16',
          connected: true,
          status: 'wifi_pairing_required',
          capabilities: ['wifi', 'lock'],
        },
        {
          id: 'UDID-USB-12',
          platform: 'ios',
          name: 'iPhone 12 Pro',
          connected: true,
          status: 'coredevice_ready',
          capabilities: ['lock', 'ocr', 'coredevice_screenshot', 'coredevice_hid', 'swipe', 'tap'],
        },
      ],
    });
    const { bridge, emitState } = makeMockBridge(baseState, true);

    render(h(LocalAutomationPanel, { bridgeOverride: bridge }));

    await waitFor(() => {
      expect(screen.getByTestId('la-phone-status-UDID-WIFI-16').textContent).toContain('Wi-Fi pairing needed');
    });
    expect(screen.queryByText(/USB required/)).toBeNull();

    // One-click Wi-Fi pair on unpaired Wi-Fi iPhone
    fireEvent.click(screen.getByTestId('la-pair-ios-wifi-UDID-WIFI-16'));
    expect(bridge.pairIosWifi).toHaveBeenCalledWith({ deviceId: 'UDID-WIFI-16', mode: 'auto' });

    // Wait for first call to settle so the double-click guard re-enables buttons
    await waitFor(() => {
      expect((screen.getByTestId('la-pair-ios-wifi-usb-UDID-USB-12') as HTMLButtonElement).disabled).toBe(false);
    });

    // USB-connected iPhone also offers one-click Wi-Fi provisioning
    fireEvent.click(screen.getByTestId('la-pair-ios-wifi-usb-UDID-USB-12'));
    expect(bridge.pairIosWifi).toHaveBeenCalledWith({ deviceId: 'UDID-USB-12', mode: 'usb' });

    await waitFor(() => {
      expect((screen.getByTestId('la-pair-ios-wifi-wireless-btn') as HTMLButtonElement).disabled).toBe(false);
    });

    // Zero-USB wireless pairing button
    fireEvent.click(screen.getByTestId('la-pair-ios-wifi-wireless-btn'));
    expect(bridge.pairIosWifi).toHaveBeenCalledWith({ mode: 'wireless' });

    // Stream pin_ready: prominent 6-digit PIN + buttons disabled
    emitState({
      ...baseState,
      iosWifiPairing: {
        active: true,
        udid: 'UDID-WIFI-16',
        mode: 'wireless',
        status: 'pin_ready',
        pin: '739204',
        updatedAtMs: 1001,
      },
    });

    await waitFor(() => {
      expect(screen.getByTestId('la-ios-wifi-pairing-pin').textContent).toBe('739204');
    });
    expect((screen.getByTestId('la-pair-ios-wifi-UDID-WIFI-16') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('la-pair-ios-wifi-wireless-btn') as HTMLButtonElement).disabled).toBe(true);

    // Stream paired + refreshed coredevice_ready chip
    emitState({
      ...baseState,
      phoneDevices: [
        {
          id: 'UDID-WIFI-16',
          platform: 'ios',
          name: 'iPhone 16',
          connected: true,
          status: 'coredevice_ready',
          capabilities: ['wifi', 'lock', 'ocr', 'coredevice_screenshot', 'coredevice_hid', 'swipe', 'tap'],
        },
      ],
      iosWifiPairing: {
        active: false,
        udid: 'UDID-WIFI-16',
        mode: 'wireless',
        status: 'paired',
        updatedAtMs: 1002,
      },
    });

    await waitFor(() => {
      expect(screen.getByTestId('la-phone-status-UDID-WIFI-16').textContent).toContain('CoreDevice ready');
      expect(screen.getByTestId('la-ios-wifi-pairing-banner').textContent).toContain('iOS Wi-Fi pairing complete');
    });

    fireEvent.click(screen.getByTestId('la-ios-wifi-pairing-dismiss'));
    await waitFor(() => {
      expect(screen.queryByTestId('la-ios-wifi-pairing-banner')).toBeNull();
    });
  });

  it('shows localized failure banner with retry and renders wifi_pairing_required hint in rule editor', async () => {
    const baseState = makeBaseState({
      phoneDevices: [
        {
          id: 'UDID-WIFI-16',
          platform: 'ios',
          name: 'iPhone 16',
          connected: true,
          status: 'wifi_pairing_required',
          capabilities: ['wifi', 'lock'],
        },
      ],
      iosWifiPairing: {
        active: false,
        udid: 'UDID-WIFI-16',
        mode: 'auto',
        status: 'failed',
        error: 'ios_wireless_pair_timeout: timed out',
        updatedAtMs: 2001,
      },
    });
    const { bridge } = makeMockBridge(baseState, true);

    render(h(LocalAutomationPanel, { bridgeOverride: bridge }));

    await waitFor(() => {
      expect(screen.getByTestId('la-ios-wifi-pairing-banner').textContent).toContain('Timed out waiting for an iPhone');
    });
    fireEvent.click(screen.getByTestId('la-ios-wifi-pairing-retry'));
    expect(bridge.pairIosWifi).toHaveBeenCalledWith({ deviceId: 'UDID-WIFI-16', mode: 'auto' });

    fireEvent.click(screen.getByTestId('la-add-rule-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('la-ios-wifi-pairing-hint')).toBeTruthy();
    });
  });

  it('renders phone chips safely when running on an older bridge without pairIosWifi', async () => {
    const baseState = makeBaseState({
      phoneDevices: [
        {
          id: 'UDID-WIFI-16',
          platform: 'ios',
          name: 'iPhone 16',
          connected: true,
          status: 'wifi_pairing_required',
          capabilities: ['wifi', 'lock'],
        },
        {
          id: 'UDID-OFFLINE',
          platform: 'ios',
          name: 'iPhone Offline',
          connected: false,
          status: 'wifi_unreachable',
          capabilities: ['wifi'],
        },
      ],
    });
    const { bridge } = makeMockBridge(baseState, false);

    render(h(LocalAutomationPanel, { bridgeOverride: bridge }));

    await waitFor(() => {
      expect(screen.getByTestId('la-phone-status-UDID-WIFI-16').textContent).toContain('Wi-Fi pairing needed');
      expect(screen.getByTestId('la-phone-status-UDID-OFFLINE').textContent).toContain('Wi-Fi offline');
    });
    expect(screen.queryByTestId('la-pair-ios-wifi-UDID-WIFI-16')).toBeNull();
    expect(screen.queryByTestId('la-pair-ios-wifi-wireless-btn')).toBeNull();
  });
});
