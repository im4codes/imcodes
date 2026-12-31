import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { h } from 'preact';
import { render, cleanup, fireEvent, screen, waitFor } from '@testing-library/preact';
import {
  createDefaultLocalAutomationConfig,
  type LocalAutomationConfig,
  type LocalAutomationState,
} from '@shared/local-automation.js';
import type { PcAppLocalAutomationBridge } from '../../src/native-platform.js';
import { LocalAutomationPanel } from '../../src/components/LocalAutomationPanel.js';

const LOCALES = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'] as const;
const LOCALE_DIR = path.resolve(__dirname, '../../src/i18n/locales');
const enJson = JSON.parse(readFileSync(path.join(LOCALE_DIR, 'en.json'), 'utf8')) as Record<string, any>;

function lookupEn(key: string): string {
  const parts = key.split('.');
  let cur: any = enJson;
  for (const p of parts) {
    if (cur && typeof cur === 'object' && p in cur) cur = cur[p];
    else return key;
  }
  return typeof cur === 'string' ? cur : key;
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => lookupEn(key),
    i18n: { language: 'en' },
  }),
}));

function makeState(overrides: Partial<LocalAutomationState> = {}): LocalAutomationState {
  const config = createDefaultLocalAutomationConfig();
  config.bluetooth.enabled = true;
  config.bluetooth.requireDeviceUnlocked = true;
  config.bluetooth.autoUnlockEnabled = true;
  config.phoneKeywordRules = [
    {
      id: 'rule-1',
      name: 'Alert',
      enabled: true,
      devicePlatform: null,
      deviceId: null,
      detectionMode: 'ui_text',
      checkIntervalSec: 3,
      cooldownSec: 3,
      pauseWhenPcLocked: true,
      scanRegion: { kind: 'bottom_percent', percent: 15 },
      matchMode: 'any',
      keywords: ['alert'],
      excludeKeywords: [],
      actions: [{ type: 'lock_pc' }],
    },
  ];
  return {
    available: true,
    running: true,
    reason: null,
    helperPath: '/tmp/imcodes-local-automation',
    configPath: '/tmp/test-user-data/local-automation.json',
    config,
    pcLocked: false,
    bluetoothDevices: [
      { id: '08:c7:b5:41:69:72', name: 'iPhone 16', paired: true, connected: false, rssi: -68 },
    ],
    phoneDevices: [],
    proximityStatus: {
      pcLocked: false,
      bleState: 'scanning',
      bleCompanionSeen: false,
      bleCompanionVerified: false,
      armedForLock: true,
      weakStreak: 0,
      weakThresholdCount: 3,
      nearStreak: 0,
      nearThresholdCount: 2,
      cooldownRemainingSec: 0,
      keepAwakeActive: false,
      devices: [],
    },
    proximityUnlockEnabled: true,
    proximityUnlock: {
      supported: true,
      enabled: true,
      autoUnlockConfigured: true,
      edgeReachable: true,
    },
    proximityUnlockProofPaired: true,
    lastUnlockBlockReason: null,
    lastUnlockBlockDetail: null,
    lastError: null,
    ...overrides,
  };
}

describe('LocalAutomation keep-awake toggle & status pill', () => {
  afterEach(() => {
    cleanup();
  });

  it('persists keepAwakeWhileNear concurrently without clobbering other fields and renders live active pill', async () => {
    let persisted = makeState().config;
    const calls: LocalAutomationConfig[] = [];
    let currentState = makeState({ config: persisted });
    let resolveFirst!: (val: { ok: true; state: LocalAutomationState }) => void;

    const bridge: PcAppLocalAutomationBridge = {
      getState: vi.fn(async () => currentState),
      updateConfig: vi.fn((cfg: LocalAutomationConfig) => {
        calls.push(cfg);
        if (calls.length === 1) {
          return new Promise<{ ok: true; state: LocalAutomationState }>((resolve) => {
            resolveFirst = resolve;
          });
        }
        persisted = cfg;
        currentState = { ...currentState, config: cfg };
        return Promise.resolve({ ok: true, state: currentState });
      }),
    };

    render(h(LocalAutomationPanel, { bridgeOverride: bridge }));

    const toggle = await screen.findByTestId('la-keep-awake-while-near-toggle') as HTMLInputElement;
    await waitFor(() => expect(toggle.disabled).toBe(false));
    expect(toggle.checked).toBe(false);
    expect(screen.queryByTestId('la-keep-awake-active-pill')).toBeNull();

    // Flip toggle (IPC #1 pending) and immediately edit threshold + click Save (IPC #2 queued).
    fireEvent.click(toggle);
    const lockInput = screen.getByTestId('la-lock-threshold') as HTMLInputElement;
    fireEvent.input(lockInput, { target: { value: '-85' } });
    const saveBtn = screen.getByRole('button', { name: lookupEn('local_automation.save_config') });
    fireEvent.click(saveBtn);

    await waitFor(() => expect(calls.length).toBe(1));
    expect(calls[0].bluetooth.keepAwakeWhileNear).toBe(true);
    expect(calls[0].bluetooth.requireDeviceUnlocked).toBe(true);
    expect(calls[0].bluetooth.autoUnlockEnabled).toBe(true);
    expect(calls[0].phoneKeywordRules).toHaveLength(1);

    // Resolve IPC #1 -> IPC #2 MUST preserve keepAwakeWhileNear=true while saving threshold -85.
    persisted = calls[0];
    currentState = {
      ...currentState,
      config: persisted,
      proximityStatus: {
        ...currentState.proximityStatus!,
        keepAwakeActive: true,
      },
    };
    resolveFirst({ ok: true, state: currentState });

    await waitFor(() => expect(calls.length).toBe(2));
    expect(calls[1].bluetooth.lockThresholdDbm).toBe(-85);
    expect(calls[1].bluetooth.keepAwakeWhileNear).toBe(true);
    expect(calls[1].bluetooth.requireDeviceUnlocked).toBe(true);
    expect(calls[1].bluetooth.autoUnlockEnabled).toBe(true);
    expect(calls[1].phoneKeywordRules).toHaveLength(1);

    await waitFor(() => expect(screen.getByTestId('la-keep-awake-active-pill')).toBeTruthy());
  });

  it('rolls back optimistic toggle on failure so subsequent Save does not re-write unconfirmed value', async () => {
    const initial = makeState();
    const calls: LocalAutomationConfig[] = [];
    const bridge: PcAppLocalAutomationBridge = {
      getState: vi.fn(async () => initial),
      updateConfig: vi.fn(async (cfg: LocalAutomationConfig) => {
        calls.push(cfg);
        if (calls.length === 1) {
          return { ok: false, error: 'disk_full' };
        }
        return { ok: true, state: { ...initial, config: cfg } };
      }),
    };

    render(h(LocalAutomationPanel, { bridgeOverride: bridge }));
    const toggle = await screen.findByTestId('la-keep-awake-while-near-toggle') as HTMLInputElement;
    await waitFor(() => expect(toggle.disabled).toBe(false));

    fireEvent.click(toggle);
    await waitFor(() => expect(calls.length).toBe(1));
    expect(calls[0].bluetooth.keepAwakeWhileNear).toBe(true);
    await waitFor(() => expect(toggle.checked).toBe(false));

    const saveBtn = screen.getByRole('button', { name: lookupEn('local_automation.save_config') });
    fireEvent.click(saveBtn);
    await waitFor(() => expect(calls.length).toBe(2));
    expect(calls[1].bluetooth.keepAwakeWhileNear).toBe(false);
  });

  it('hides active pill when legacy proximityStatus omits keepAwakeActive', async () => {
    const st = makeState();
    delete st.proximityStatus!.keepAwakeActive;
    const bridge: PcAppLocalAutomationBridge = {
      getState: vi.fn(async () => st),
    };
    render(h(LocalAutomationPanel, { bridgeOverride: bridge }));
    await screen.findByTestId('la-keep-awake-while-near-toggle');
    expect(screen.queryByTestId('la-keep-awake-active-pill')).toBeNull();
  });

  it('defines keep-awake i18n keys in all 7 locales', () => {
    const requiredKeys = [
      'keep_awake_while_near_label',
      'keep_awake_while_near_desc',
      'keep_awake_active_pill',
    ] as const;
    for (const locale of LOCALES) {
      const json = JSON.parse(readFileSync(path.join(LOCALE_DIR, `${locale}.json`), 'utf8')) as Record<string, any>;
      for (const key of requiredKeys) {
        const val = json?.local_automation?.[key];
        expect(typeof val, `${locale}.local_automation.${key}`).toBe('string');
        expect(val.trim().length, `${locale}.local_automation.${key} non-empty`).toBeGreaterThan(0);
      }
    }
  });
});
