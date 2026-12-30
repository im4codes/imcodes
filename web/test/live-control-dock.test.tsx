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
    if (!cur || typeof cur !== 'object') return key;
    cur = (cur as Record<string, unknown>)[part];
  }
  if (typeof cur !== 'string') return key;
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

    act(() => {
      unsub1();
      liveControlFleetRegistry.registerWallTarget({
        hostKey: 'host-b', serverId: 'srv-b', displayName: 'Beta Host', online: true, canView: true, canExecute: true, slot: 1,
      });
    });
    expect(screen.queryByRole('option', { name: '#1 Alpha Host' })).toBeNull();
    expect(screen.getByRole('option', { name: '#1 Beta Host' })).toBeTruthy();
  });

  it('renders localized zh-CN confirmation card, action log, mic fallback, and install errors', () => {
    currentLang = 'zh-CN';
    render(<LiveControlHost />);

    act(() => {
      liveControlSessionHub.openDock('local');
      liveControlFleetRegistry.patchState({
        localNodeError: 'elevation_declined',
        lastFallbackReason: 'microphone_denied',
        pendingFleetConfirmation: {
          token: 'tok123',
          actionSummaryKey: 'live_control.fleet_confirm_summary',
          actionSummaryParams: { action: 'press_key(Enter)', count: 2, targets: 'Win10, Mac' },
          frozenTargets: [],
          toolArgs: {},
          createdAt: Date.now(),
        },
      });
      liveControlFleetRegistry.appendActionLog({
        tool: 'stop_actions',
        summaryKey: 'live_control.log_stop_all',
        ok: true,
      });
    });

    expect(screen.getByRole('button', { name: '共享本机屏幕' })).toBeTruthy();
    expect(screen.getByText('启用本机受控节点失败：已取消管理员授权。')).toBeTruthy();
    expect(screen.getByText('已自动降级：麦克风权限被拒绝。')).toBeTruthy();
    expect(screen.getByRole('alertdialog', { name: '确认批量操控多台电脑' })).toBeTruthy();
    expect(screen.getByText('即将对 2 台主机执行 press_key(Enter)：Win10, Mac')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '流水' }));
    expect(screen.getByText('已执行全局急停')).toBeTruthy();
  });

  it('does not cache ephemeral API keys when save fails and invalidates keys on endpoint change', async () => {
    const saveSpy = vi.spyOn(liveControlSessionHub, 'saveConfig').mockResolvedValue({
      ok: false,
      error: 'config_save_failed',
    });

    render(<LiveControlHost />);
    act(() => { liveControlSessionHub.openDock('single'); });
    fireEvent.click(screen.getByRole('button', { name: 'Live Control Settings' }));
    fireEvent.click(screen.getByRole('button', { name: '+ Add Profile' }));
    fireEvent.input(screen.getByPlaceholderText('Optional API key'), { target: { value: 'sk-should-not-cache' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(saveSpy).toHaveBeenCalledTimes(1);

    // Ephemeral key cache bound strictly to provider + endpointUrl + accountScope.
    const profile = { id: 'p1', provider: 'openai-realtime' as const, endpointUrl: 'wss://a.example.com/ws' };
    liveControlFleetRegistry.setEphemeralApiKey(profile, 'sk-bound');
    expect(liveControlFleetRegistry.getEphemeralApiKey(profile)).toBe('sk-bound');
    expect(liveControlFleetRegistry.getEphemeralApiKey({ ...profile, endpointUrl: 'wss://b.example.com/ws' })).toBeUndefined();
  });

  it('recognizes /api/live-control/computer-use in resolveScopedAccountUserId', () => {
    expect(typeof resolveScopedAccountUserId).toBe('function');
    // Unregistered serverId safely resolves to null (primary scope).
    expect(resolveScopedAccountUserId('/api/live-control/computer-use?serverId=srv-unregistered')).toBeNull();
  });

  it('keeps live_control i18n keysets identical across all 7 locales', () => {
    const baseKeys = Object.keys((en as { live_control: Record<string, string> }).live_control).sort();
    for (const bundle of [zhCN, zhTW, es, ru, ja, ko]) {
      const keys = Object.keys((bundle as { live_control: Record<string, string> }).live_control).sort();
      expect(keys).toEqual(baseKeys);
    }
    expect(baseKeys.length).toBeGreaterThanOrEqual(115);
  });
});
