import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import {
  LOCAL_AUTOMATION_APP_FILTER_STATUS,
  createDefaultLocalAutomationConfig,
  type LocalAutomationPhoneKeywordRule,
  type LocalAutomationState,
} from '@shared/local-automation.js';
import type { PcAppLocalAutomationBridge } from '../../src/native-platform.js';
import { LocalAutomationPanel } from '../../src/components/LocalAutomationPanel.js';

const LOCALE_DIR = path.resolve(__dirname, '../../src/i18n/locales');
const LOCALES = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'] as const;
const enJson = JSON.parse(readFileSync(path.join(LOCALE_DIR, 'en.json'), 'utf8')) as Record<string, any>;

function lookupEn(key: string, opts?: Record<string, unknown>): string {
  const parts = key.split('.');
  let cur: any = enJson;
  for (const p of parts) {
    if (cur && typeof cur === 'object' && p in cur) cur = cur[p];
    else return key;
  }
  if (typeof cur !== 'string') return key;
  if (!opts) return cur;
  return cur.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(opts[k] ?? ''));
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => lookupEn(key, opts),
    i18n: { language: 'en' },
  }),
}));

function makeState(overrides: Partial<LocalAutomationState> = {}): LocalAutomationState {
  const config = createDefaultLocalAutomationConfig();
  config.phoneKeywordRules = [
    {
      id: 'rule-app-1',
      name: 'Scroll Rule',
      enabled: true,
      devicePlatform: 'ios',
      deviceId: 'iphone-1',
      detectionMode: 'ocr',
      checkIntervalSec: 3,
      cooldownSec: 3,
      pauseWhenPcLocked: true,
      scanRegion: { kind: 'full' },
      matchMode: 'any',
      keywords: ['跳过'],
      excludeKeywords: [],
      allowedApps: ['抖音', 'com.ss.iphone.ugc.Aweme'],
      blockedApps: ['淘宝', 'IM.codes'],
      actions: [],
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
    bluetoothDevices: [],
    phoneDevices: [
      {
        platform: 'ios',
        id: 'iphone-1',
        name: 'iPhone 12 Pro',
        connected: true,
        status: 'coredevice_ready',
        capabilities: ['ocr', 'coredevice_screenshot', 'coredevice_hid'],
      },
    ],
    ruleStatuses: [
      {
        ruleId: 'rule-app-1',
        lastScanAtMs: 1_700_000_000_000,
        foregroundApp: { bundleId: 'com.taobao.taobao', name: '淘宝' },
        appFilterStatus: LOCAL_AUTOMATION_APP_FILTER_STATUS.blocked,
        lastScanTotalHits: 0,
        lastRecognizedTexts: [],
      },
    ],
    proximityUnlockEnabled: false,
    proximityUnlock: {
      supported: false,
      enabled: false,
      autoUnlockConfigured: false,
      edgeReachable: false,
    },
    proximityUnlockProofPaired: false,
    lastUnlockBlockReason: null,
    lastUnlockBlockDetail: null,
    lastError: null,
    ...overrides,
  };
}

describe('LocalAutomation per-rule app allowlist & blocklist', () => {
  afterEach(() => {
    cleanup();
  });

  it('loads, edits, saves allowedApps/blockedApps and shows foreground diagnostics in inspector', async () => {
    let savedRule: LocalAutomationPhoneKeywordRule | null = null;
    let currentState = makeState();
    const bridge: PcAppLocalAutomationBridge = {
      getState: vi.fn(async () => currentState),
      upsertRule: vi.fn(async (rule: LocalAutomationPhoneKeywordRule) => {
        savedRule = rule;
        currentState = {
          ...currentState,
          config: {
            ...currentState.config,
            phoneKeywordRules: [rule],
          },
          ruleStatuses: [
            {
              ruleId: rule.id,
              lastScanAtMs: 1_700_000_000_000,
              foregroundApp: null,
              appFilterStatus: LOCAL_AUTOMATION_APP_FILTER_STATUS.foregroundUnavailable,
              lastScanTotalHits: 0,
              lastRecognizedTexts: [],
            },
          ],
        };
        return { ok: true, state: currentState };
      }),
    };

    render(<LocalAutomationPanel bridgeOverride={bridge} />);
    await waitFor(() => expect(screen.getByTestId('la-rule-allowed-pill-rule-app-1')).toBeTruthy());
    expect(screen.getByTestId('la-rule-blocked-pill-rule-app-1')).toBeTruthy();

    // Open inspector to verify foreground app chip and blocked status alert.
    fireEvent.click(screen.getByTestId('la-inspector-toggle-rule-app-1'));
    expect(screen.getByTestId('la-inspector-fg-app-rule-app-1').textContent).toContain('淘宝');
    expect(screen.getByTestId('la-inspector-app-filter-rule-app-1').textContent).toContain('blocked app');

    // Edit rule allowedApps and blockedApps, save, and verify persisted payload.
    fireEvent.click(screen.getByText('Edit'));
    const allowedInput = screen.getByTestId('la-rule-allowed-apps') as HTMLTextAreaElement;
    const blockedInput = screen.getByTestId('la-rule-blocked-apps') as HTMLTextAreaElement;
    expect(allowedInput.value).toContain('抖音');
    expect(blockedInput.value).toContain('淘宝');

    fireEvent.input(allowedInput, { target: { value: '小红书, com.xingin.discover' } });
    fireEvent.input(blockedInput, { target: { value: '支付宝\ncodes.im.ios' } });
    fireEvent.click(screen.getByTestId('la-save-rule-btn'));

    await waitFor(() => expect(savedRule).not.toBeNull());
    expect(savedRule!.allowedApps).toEqual(['小红书', 'com.xingin.discover']);
    expect(savedRule!.blockedApps).toEqual(['支付宝', 'codes.im.ios']);

    // Warning pill surfaces when foreground app cannot be determined.
    await waitFor(() => expect(screen.getByTestId('la-rule-fg-unavail-rule-app-1')).toBeTruthy());
  });

  it('defines all app filter translation keys across all 7 locales', () => {
    const requiredKeys = [
      'allowed_apps_label',
      'allowed_apps_placeholder',
      'allowed_apps_hint',
      'blocked_apps_label',
      'blocked_apps_placeholder',
      'blocked_apps_hint',
      'app_filter_allowed_badge',
      'app_filter_blocked_badge',
      'app_filter_foreground_unavailable',
      'app_filter_skipped_blocked',
      'app_filter_skipped_not_allowed',
      'inspector_foreground_app',
    ];
    for (const locale of LOCALES) {
      const json = JSON.parse(readFileSync(path.join(LOCALE_DIR, `${locale}.json`), 'utf8')) as {
        local_automation?: Record<string, string>;
      };
      for (const key of requiredKeys) {
        const val = json.local_automation?.[key];
        expect(typeof val, `${locale}.local_automation.${key}`).toBe('string');
        expect((val ?? '').trim().length, `${locale}.local_automation.${key}`).toBeGreaterThan(0);
      }
    }
  });
});
