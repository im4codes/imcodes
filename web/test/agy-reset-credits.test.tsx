/**
 * @vitest-environment jsdom
 */
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGY_SDK_PROVIDER_ID } from '@shared/agy-agent.js';
import {
  AGY_BANKED_RESETS_DAEMON_DEADLINE_MS,
  AGY_BANKED_RESETS_ERROR,
  AGY_BANKED_RESETS_MSG,
  AGY_BANKED_RESETS_PREF_KEY,
  AGY_BANKED_RESETS_SERVER_ROUTE_TTL_MS,
  AGY_BANKED_RESETS_WEB_TIMEOUT_MS,
} from '@shared/agy-banked-resets.js';

const prefState = new Map<string, string | null>();
const prefSaveMocks = new Map<string, ReturnType<typeof vi.fn>>();

vi.mock('../src/hooks/usePref.js', () => ({
  parseBooleanish: (v: unknown) => {
    if (typeof v === 'boolean') return v;
    if (v === 'true') return true;
    if (v === 'false') return false;
    return null;
  },
  usePref: (key: string) => {
    if (!prefSaveMocks.has(key)) {
      prefSaveMocks.set(key, vi.fn(async (val: unknown) => {
        prefState.set(key, val === null || val === undefined ? null : String(val));
      }));
    }
    const raw = prefState.get(key) ?? null;
    const value = raw === 'true' ? true : raw === 'false' ? false : null;
    return {
      value,
      loaded: true,
      save: prefSaveMocks.get(key)!,
    };
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en-US', resolvedLanguage: 'en-US' },
    t: (key: string, options?: Record<string, unknown>) => {
      if (key === 'agy_credits.expires') return `expires ${String(options?.date ?? '')}`;
      if (options && typeof options.defaultValue === 'string' && key.includes('FUTURE_REASON')) {
        return options.defaultValue;
      }
      return key;
    },
  }),
}));

import {
  AGY_CONSUME_REQUEST_TIMEOUT_MS,
  AGY_LIST_REQUEST_TIMEOUT_MS,
  AgyResetCredits,
} from '../src/components/AgyResetCredits.js';
import { UsageFooter } from '../src/components/UsageFooter.js';
import type { ServerMessage, WsClient } from '../src/ws-client.js';
import en from '../src/i18n/locales/en.json';
import zhCN from '../src/i18n/locales/zh-CN.json';
import zhTW from '../src/i18n/locales/zh-TW.json';
import ja from '../src/i18n/locales/ja.json';
import ko from '../src/i18n/locales/ko.json';
import es from '../src/i18n/locales/es.json';
import ru from '../src/i18n/locales/ru.json';
import { readStylesheetWithImports } from './helpers/read-css.js';

describe('AgyResetCredits & UsageFooter integration', () => {
  beforeEach(() => {
    prefState.clear();
    prefSaveMocks.clear();
    vi.restoreAllMocks();
  });

  afterEach(() => cleanup());

  it('requires Keychain opt-in before claiming, renders remainingCount/bucketIds/ineligible reason, and claims when authorized', async () => {
    let handler: ((msg: ServerMessage) => void) | null = null;
    const listAgyBankedResets = vi.fn();
    const consumeAgyBankedReset = vi.fn();
    const setAgyBankedResetsOptIn = vi.fn();
    const wsClient = {
      listAgyBankedResets,
      consumeAgyBankedReset,
      setAgyBankedResetsOptIn,
      onMessage: vi.fn((next: (msg: ServerMessage) => void) => {
        handler = next;
        return () => { handler = null; };
      }),
    } as unknown as WsClient;

    const view = render(<AgyResetCredits wsClient={wsClient} connected />);
    fireEvent.click(view.container.querySelector('.codex-credits-trigger')!);

    await waitFor(() => expect(listAgyBankedResets).toHaveBeenCalledTimes(1));
    const req1 = listAgyBankedResets.mock.calls[0]![0] as string;

    act(() => {
      handler?.({
        type: AGY_BANKED_RESETS_MSG.LIST_RESPONSE,
        requestId: req1,
        ok: true,
        optedIn: false,
        authRequired: true,
        availableCount: 2,
        resets: [
          {
            resetId: 'rst_1',
            displayLabel: 'Weekly Banked Reset',
            expireTime: '2026-12-20T00:00:00Z',
            claimable: true,
            remainingCount: 2,
            bucketIds: ['gemini-weekly'],
          },
          {
            resetId: 'rst_2',
            displayLabel: '3P Reset',
            claimable: false,
            ineligibleReason: 'USAGE_BELOW_THRESHOLD',
            remainingCount: 1,
            bucketIds: ['3p-weekly'],
          },
        ],
      } as ServerMessage);
    });

    await waitFor(() => {
      expect(view.container.querySelector('.reset-credits-count-badge')?.textContent).toBe('×2');
    });
    expect(view.container.textContent).toContain('gemini-weekly');
    expect(view.container.textContent).toContain('agy_credits.auth_needed_to_claim');
    expect(view.container.textContent).toContain('agy_credits.ineligible_USAGE_BELOW_THRESHOLD');
    expect(consumeAgyBankedReset).not.toHaveBeenCalled();

    // User authorizes Keychain access via window.confirm
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    fireEvent.click(view.container.querySelector('.reset-credits-auth-btn')!);
    expect(confirmSpy).toHaveBeenCalledWith('agy_credits.auth_confirm');
    expect(prefSaveMocks.get(AGY_BANKED_RESETS_PREF_KEY)).toHaveBeenCalledWith(true);
    expect(setAgyBankedResetsOptIn).toHaveBeenCalledWith(true);
    expect(listAgyBankedResets).toHaveBeenCalledTimes(2);

    // Re-render with opted-in preference active to simulate live authorized panel
    cleanup();
    prefState.set(AGY_BANKED_RESETS_PREF_KEY, 'true');
    const view2 = render(<AgyResetCredits wsClient={wsClient} connected />);
    fireEvent.click(view2.container.querySelector('.codex-credits-trigger')!);
    await waitFor(() => expect(listAgyBankedResets).toHaveBeenCalledTimes(3));
    const req3 = listAgyBankedResets.mock.calls[2]![0] as string;

    act(() => {
      handler?.({
        type: AGY_BANKED_RESETS_MSG.LIST_RESPONSE,
        requestId: req3,
        ok: true,
        optedIn: true,
        authRequired: false,
        availableCount: 1,
        resets: [{
          resetId: 'rst_1',
          displayLabel: 'Weekly Banked Reset',
          claimable: true,
          remainingCount: 1,
          bucketIds: ['gemini-weekly'],
        }],
      } as ServerMessage);
    });

    await waitFor(() => expect(view2.container.textContent).toContain('agy_credits.auth_enabled'));
    const claimBtn = Array.from(view2.container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'agy_credits.reset_now',
    )!;
    fireEvent.click(claimBtn);
    const confirmBtn = Array.from(view2.container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'agy_credits.confirm_yes',
    )!;
    fireEvent.click(confirmBtn);

    expect(consumeAgyBankedReset).toHaveBeenCalledTimes(1);
    const [consumeReqId, creditId, idemKey] = consumeAgyBankedReset.mock.calls[0]!;
    expect(creditId).toBe('rst_1');
    expect(typeof idemKey).toBe('string');
    expect(idemKey.length).toBeGreaterThan(0);

    act(() => {
      handler?.({
        type: AGY_BANKED_RESETS_MSG.CONSUME_RESPONSE,
        requestId: consumeReqId,
        ok: true,
        outcome: 'reset',
      } as ServerMessage);
    });
    await waitFor(() => expect(view2.container.textContent).toContain('agy_credits.outcome_reset'));
  });

  it('mounts reset-credits trigger in UsageFooter for both agy-sdk and agy sessions', () => {
    const wsClient = {
      listAgyBankedResets: vi.fn(),
      consumeAgyBankedReset: vi.fn(),
      setAgyBankedResetsOptIn: vi.fn(),
      onMessage: vi.fn(() => () => undefined),
    } as unknown as WsClient;

    for (const agentType of [AGY_SDK_PROVIDER_ID, 'agy']) {
      const { container } = render(
        <UsageFooter
          usage={{ inputTokens: 100, cacheTokens: 0, contextWindow: 1_000_000, model: 'gemini-4-carbon-medium' }}
          sessionName={`sess-${agentType}`}
          agentType={agentType}
          wsClient={wsClient}
          connected
        />,
      );
      expect(container.querySelector('.codex-credits-trigger')?.textContent).toContain('agy_credits.button');
      cleanup();
    }
  });

  it('has identical agy_credits i18n keys across all 7 locales', () => {
    const locales = { en, 'zh-CN': zhCN, 'zh-TW': zhTW, ja, ko, es, ru };
    const enKeys = Object.keys(en.agy_credits).sort();
    expect(enKeys.length).toBeGreaterThan(15);
    for (const [name, localeObj] of Object.entries(locales)) {
      const keys = Object.keys((localeObj as { agy_credits?: Record<string, string> }).agy_credits ?? {}).sort();
      expect(keys, `locale ${name} agy_credits keys`).toEqual(enKeys);
    }
  });

  it('recovers controls on old-daemon list & consume timeouts and allows revoke even while loading', async () => {
    vi.useFakeTimers();
    prefState.set(AGY_BANKED_RESETS_PREF_KEY, 'true');
    let handler: ((msg: ServerMessage) => void) | null = null;
    const listAgyBankedResets = vi.fn();
    const consumeAgyBankedReset = vi.fn();
    const setAgyBankedResetsOptIn = vi.fn();
    const wsClient = {
      listAgyBankedResets,
      consumeAgyBankedReset,
      setAgyBankedResetsOptIn,
      onMessage: vi.fn((next: (msg: ServerMessage) => void) => {
        handler = next;
        return () => { handler = null; };
      }),
    } as unknown as WsClient;

    try {
      const view = render(<AgyResetCredits wsClient={wsClient} connected />);
      fireEvent.click(view.container.querySelector('.codex-credits-trigger')!);
      expect(listAgyBankedResets).toHaveBeenCalledTimes(1);

      const refreshBtn = view.container.querySelector('.codex-credits-refresh') as HTMLButtonElement;
      const revokeBtn = view.container.querySelector('.reset-credits-auth-revoke') as HTMLButtonElement;
      expect(refreshBtn.disabled).toBe(true);
      // Revoke remains accessible without hanging on a silent old daemon.
      expect(revokeBtn.disabled).toBe(false);

      await act(async () => {
        vi.advanceTimersByTime(AGY_LIST_REQUEST_TIMEOUT_MS + 50);
      });
      expect(refreshBtn.disabled).toBe(false);
      expect(view.container.textContent).toContain('agy_credits.error_timeout');

      // Now deliver a list response and verify a hung consume request also times out cleanly, preserving idempotencyKey.
      fireEvent.click(refreshBtn);
      const listReq2 = listAgyBankedResets.mock.calls[1]![0] as string;
      await act(async () => {
        handler?.({
          type: AGY_BANKED_RESETS_MSG.LIST_RESPONSE,
          requestId: listReq2,
          ok: true,
          optedIn: true,
          availableCount: 1,
          resets: [{ resetId: 'rst_to', displayLabel: 'Timeout Test', claimable: true, remainingCount: 1, bucketIds: [] }],
        } as ServerMessage);
      });
      fireEvent.click(Array.from(view.container.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'agy_credits.reset_now')!);
      fireEvent.click(Array.from(view.container.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'agy_credits.confirm_yes')!);
      expect(consumeAgyBankedReset).toHaveBeenCalledTimes(1);
      expect(refreshBtn.disabled).toBe(true);

      await act(async () => {
        vi.advanceTimersByTime(AGY_CONSUME_REQUEST_TIMEOUT_MS + 50);
      });
      expect(refreshBtn.disabled).toBe(false);
      expect(view.container.textContent).toContain('agy_credits.error_timeout');
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers on disconnect, ignores stale generation replies, preserves idempotencyKey across retry, and handles close mid-consume', async () => {
    prefState.set(AGY_BANKED_RESETS_PREF_KEY, 'true');
    let handler: ((msg: ServerMessage) => void) | null = null;
    const listAgyBankedResets = vi.fn();
    const consumeAgyBankedReset = vi.fn();
    const wsClient = {
      listAgyBankedResets,
      consumeAgyBankedReset,
      setAgyBankedResetsOptIn: vi.fn(),
      onMessage: vi.fn((next: (msg: ServerMessage) => void) => {
        handler = next;
        return () => { handler = null; };
      }),
    } as unknown as WsClient;

    const findBtn = (container: Element, label: string) =>
      Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === label);

    const view = render(<AgyResetCredits wsClient={wsClient} connected />);
    fireEvent.click(view.container.querySelector('.codex-credits-trigger')!);
    await waitFor(() => expect(listAgyBankedResets).toHaveBeenCalledTimes(1));
    const listReq1 = listAgyBankedResets.mock.calls[0]![0] as string;

    act(() => {
      handler?.({
        type: AGY_BANKED_RESETS_MSG.LIST_RESPONSE,
        requestId: listReq1,
        ok: true,
        optedIn: true,
        availableCount: 1,
        resets: [{ resetId: 'rst_retry', displayLabel: 'Retry Reset', claimable: true, remainingCount: 1, bucketIds: [] }],
      } as ServerMessage);
    });
    await waitFor(() => expect(findBtn(view.container, 'agy_credits.reset_now')).toBeTruthy());

    // Start consume #1
    fireEvent.click(findBtn(view.container, 'agy_credits.reset_now')!);
    fireEvent.click(findBtn(view.container, 'agy_credits.confirm_yes')!);
    await waitFor(() => expect(consumeAgyBankedReset).toHaveBeenCalledTimes(1));
    const [reqId1, creditId1, idemKey1] = consumeAgyBankedReset.mock.calls[0]!;
    expect(creditId1).toBe('rst_retry');

    // Disconnect clears consuming, ignores stale response from old generation
    view.rerender(<AgyResetCredits wsClient={wsClient} connected={false} />);
    act(() => {
      handler?.({
        type: AGY_BANKED_RESETS_MSG.CONSUME_RESPONSE,
        requestId: reqId1,
        ok: true,
        outcome: 'reset',
      } as ServerMessage);
    });
    expect(view.container.textContent).toContain('agy_credits.error_offline');
    expect(view.container.textContent).not.toContain('agy_credits.outcome_reset');

    // Reconnect and retry the same credit: MUST reuse the exact same idempotencyKey!
    view.rerender(<AgyResetCredits wsClient={wsClient} connected />);
    const resetNowAgain = findBtn(view.container, 'agy_credits.reset_now');
    if (resetNowAgain) fireEvent.click(resetNowAgain);
    fireEvent.click(findBtn(view.container, 'agy_credits.confirm_yes')!);
    await waitFor(() => expect(consumeAgyBankedReset).toHaveBeenCalledTimes(2));
    const [reqId2, creditId2, idemKey2] = consumeAgyBankedReset.mock.calls[1]!;
    expect(creditId2).toBe('rst_retry');
    expect(idemKey2).toBe(idemKey1);
    expect(reqId2).not.toBe(reqId1);

    // Close popover while consume #2 is in flight, deliver CONSUME_RESPONSE while closed, then reopen:
    fireEvent.click(view.container.querySelector('.codex-credits-trigger')!);
    expect(view.container.querySelector('.codex-credits-panel')).toBeNull();

    act(() => {
      handler?.({
        type: AGY_BANKED_RESETS_MSG.CONSUME_RESPONSE,
        requestId: reqId2,
        ok: true,
        outcome: 'reset',
      } as ServerMessage);
    });

    // Reopen popover: consuming is unlocked and background outcome_reset is visible!
    fireEvent.click(view.container.querySelector('.codex-credits-trigger')!);
    await waitFor(() => expect(view.container.textContent).toContain('agy_credits.outcome_reset'));
  });

  it('synchronizes layer budgets and handles slow 20s list / 37s consume without premature UI timeout, plus CLAIM_UNCERTAIN key reuse', async () => {
    expect(AGY_BANKED_RESETS_DAEMON_DEADLINE_MS).toBeLessThan(AGY_BANKED_RESETS_SERVER_ROUTE_TTL_MS);
    expect(AGY_BANKED_RESETS_SERVER_ROUTE_TTL_MS).toBeLessThan(AGY_BANKED_RESETS_WEB_TIMEOUT_MS);
    expect(AGY_LIST_REQUEST_TIMEOUT_MS).toBe(AGY_BANKED_RESETS_WEB_TIMEOUT_MS);
    expect(AGY_CONSUME_REQUEST_TIMEOUT_MS).toBe(AGY_BANKED_RESETS_WEB_TIMEOUT_MS);

    vi.useFakeTimers();
    prefState.set(AGY_BANKED_RESETS_PREF_KEY, 'true');
    let handler: ((msg: ServerMessage) => void) | null = null;
    const listAgyBankedResets = vi.fn();
    const consumeAgyBankedReset = vi.fn();
    const wsClient = {
      listAgyBankedResets,
      consumeAgyBankedReset,
      setAgyBankedResetsOptIn: vi.fn(),
      onMessage: vi.fn((next: (msg: ServerMessage) => void) => {
        handler = next;
        return () => { handler = null; };
      }),
    } as unknown as WsClient;

    try {
      const view = render(<AgyResetCredits wsClient={wsClient} connected />);
      fireEvent.click(view.container.querySelector('.codex-credits-trigger')!);
      const listReq1 = listAgyBankedResets.mock.calls[0]![0] as string;

      // 20s slow probe+HTTP list must NOT time out in browser UI.
      await act(async () => {
        vi.advanceTimersByTime(20_000);
        handler?.({
          type: AGY_BANKED_RESETS_MSG.LIST_RESPONSE,
          requestId: listReq1,
          ok: true,
          optedIn: true,
          availableCount: 1,
          resets: [{ resetId: 'rst_slow', displayLabel: 'Slow Reset', claimable: true, remainingCount: 1, bucketIds: [] }],
        } as ServerMessage);
      });
      expect(view.container.textContent).not.toContain('agy_credits.error_timeout');

      const findBtn = (label: string) =>
        Array.from(view.container.querySelectorAll('button')).find((b) => b.textContent?.trim() === label)!;
      fireEvent.click(findBtn('agy_credits.reset_now'));
      fireEvent.click(findBtn('agy_credits.confirm_yes'));
      const [consumeReq1, , idem1] = consumeAgyBankedReset.mock.calls[0]!;

      // 37s slow probe+claim settles cleanly as CLAIM_UNCERTAIN if revoked in flight, and keeps idempotencyKey.
      await act(async () => {
        vi.advanceTimersByTime(37_000);
        handler?.({
          type: AGY_BANKED_RESETS_MSG.CONSUME_RESPONSE,
          requestId: consumeReq1,
          ok: false,
          error: AGY_BANKED_RESETS_ERROR.CLAIM_UNCERTAIN,
        } as ServerMessage);
      });
      expect(view.container.textContent).toContain('agy_credits.error_claim_uncertain');
      expect(view.container.textContent).not.toContain('agy_credits.error_timeout');

      fireEvent.click(findBtn('agy_credits.reset_now'));
      fireEvent.click(findBtn('agy_credits.confirm_yes'));
      const [, , idem2] = consumeAgyBankedReset.mock.calls[1]!;
      expect(idem2).toBe(idem1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes via close button, outside pointerdown/mousedown, and Escape (returning focus to trigger) while keeping inside clicks open', async () => {
    const listAgyBankedResets = vi.fn();
    const wsClient = {
      listAgyBankedResets,
      consumeAgyBankedReset: vi.fn(),
      setAgyBankedResetsOptIn: vi.fn(),
      onMessage: vi.fn(() => () => {}),
    } as unknown as WsClient;

    const view = render(<AgyResetCredits wsClient={wsClient} connected />);
    const trigger = view.container.querySelector('.codex-credits-trigger') as HTMLButtonElement;

    // 1. Open and dismiss via close (×) button -> closes panel and restores trigger focus
    fireEvent.click(trigger);
    const closeBtn = view.container.querySelector('.codex-credits-close') as HTMLButtonElement;
    expect(closeBtn).not.toBeNull();
    expect(closeBtn.getAttribute('aria-label')).toBe('common.close');
    expect(closeBtn.disabled).toBe(false);
    fireEvent.click(closeBtn);
    expect(view.container.querySelector('.codex-credits-panel')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // 2. Inside click keeps panel open; outside pointerdown closes panel
    fireEvent.click(trigger);
    await waitFor(() => expect(listAgyBankedResets).toHaveBeenCalledTimes(2));
    const panel = view.container.querySelector('.codex-credits-panel')!;
    fireEvent(panel, new Event('pointerdown', { bubbles: true }));
    fireEvent.mouseDown(panel);
    expect(view.container.querySelector('.codex-credits-panel')).not.toBeNull();
    fireEvent(document.body, new Event('pointerdown', { bubbles: true }));
    expect(view.container.querySelector('.codex-credits-panel')).toBeNull();

    // 3. Outside mousedown also closes panel
    fireEvent.click(trigger);
    await waitFor(() => expect(listAgyBankedResets).toHaveBeenCalledTimes(3));
    expect(view.container.querySelector('.codex-credits-panel')).not.toBeNull();
    fireEvent.mouseDown(document.body);
    expect(view.container.querySelector('.codex-credits-panel')).toBeNull();

    // 4. Escape (while focused inside popover) closes panel, restores focus to trigger,
    // and consumes the event before any pre-registered bubble session-stop keydown handler
    const sessionStopSpy = vi.fn();
    const onDocKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) sessionStopSpy();
    };
    document.addEventListener('keydown', onDocKeyDown);
    try {
      fireEvent.click(trigger);
      await waitFor(() => expect(listAgyBankedResets).toHaveBeenCalledTimes(4));
      const panelCloseBtn = view.container.querySelector('.codex-credits-close') as HTMLButtonElement;
      panelCloseBtn.focus();
      expect(document.activeElement).toBe(panelCloseBtn);
      fireEvent.keyDown(panelCloseBtn, { key: 'Escape' });
      expect(view.container.querySelector('.codex-credits-panel')).toBeNull();
      expect(document.activeElement).toBe(trigger);
      expect(sessionStopSpy).not.toHaveBeenCalled();

      // Once popover is closed, Escape reaches global handler normally
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(sessionStopSpy).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener('keydown', onDocKeyDown);
    }

    // 5. Clicking trigger while open closes cleanly without double-toggle reopening
    fireEvent.click(trigger);
    await waitFor(() => expect(listAgyBankedResets).toHaveBeenCalledTimes(5));
    expect(view.container.querySelector('.codex-credits-panel')).not.toBeNull();
    fireEvent(trigger, new Event('pointerdown', { bubbles: true }));
    fireEvent.mouseDown(trigger);
    fireEvent.click(trigger);
    expect(view.container.querySelector('.codex-credits-panel')).toBeNull();

    // 6. Close button CSS guarantees >= 28x28px touch target
    const css = readStylesheetWithImports(resolve(import.meta.dirname, '../src/styles.css'));
    expect(css).toMatch(/\.codex-credits-close\s*\{[^}]*width:\s*28px;[^}]*min-width:\s*28px;[^}]*height:\s*28px;[^}]*min-height:\s*28px;/);
  });
});
