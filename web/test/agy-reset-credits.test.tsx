/**
 * @vitest-environment jsdom
 */
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGY_SDK_PROVIDER_ID } from '@shared/agy-agent.js';
import { AGY_BANKED_RESETS_MSG, AGY_BANKED_RESETS_PREF_KEY } from '@shared/agy-banked-resets.js';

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

import { AgyResetCredits } from '../src/components/AgyResetCredits.js';
import { UsageFooter } from '../src/components/UsageFooter.js';
import type { ServerMessage, WsClient } from '../src/ws-client.js';
import en from '../src/i18n/locales/en.json';
import zhCN from '../src/i18n/locales/zh-CN.json';
import zhTW from '../src/i18n/locales/zh-TW.json';
import ja from '../src/i18n/locales/ja.json';
import ko from '../src/i18n/locales/ko.json';
import es from '../src/i18n/locales/es.json';
import ru from '../src/i18n/locales/ru.json';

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
});
