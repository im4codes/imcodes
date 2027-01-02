/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/preact';
import {
  ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC,
  ADVISORY_COUNCIL_VOTE_VISIBILITY,
  type AdvisoryCouncilConfig,
} from '@shared/advisory-council.js';
import en from '../src/i18n/locales/en.json';
import zhCN from '../src/i18n/locales/zh-CN.json';
import zhTW from '../src/i18n/locales/zh-TW.json';
import es from '../src/i18n/locales/es.json';
import ru from '../src/i18n/locales/ru.json';
import ja from '../src/i18n/locales/ja.json';
import ko from '../src/i18n/locales/ko.json';

const mockFetchCouncil = vi.fn();

vi.mock('../src/api/advisory-council.js', () => ({
  fetchAdvisoryCouncilConfig: (...args: unknown[]) => mockFetchCouncil(...args),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key),
    i18n: { language: 'zh-CN', changeLanguage: vi.fn() },
  }),
}));

import {
  OpcCouncilSeatChips,
  OpcDepartmentCouncilSummary,
  __resetOpcCouncilHydrationCacheForTests,
} from '../src/components/opc/OpcDepartmentCouncilSummary.js';
import {
  __resetAdvisoryCouncilStoreForTests,
  setAdvisoryCouncilConfig,
} from '../src/stores/advisory-council-store.js';

function makeConfig(visibility: 'blind' | 'public' = 'blind'): AdvisoryCouncilConfig {
  return {
    templateId: 'balanced_2',
    defaultVisibility: visibility,
    timeoutSec: ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC,
    updatedAt: 1000,
    slots: [
      {
        slotId: 's1',
        roleKey: 'architect',
        roleLabel: 'Principal Architect',
        stance: 'Guard boundaries',
        agentType: 'codex-sdk',
        model: 'gpt-6.2-sol',
        sessionName: 'deck_sub_s1',
      },
      {
        slotId: 's2',
        roleKey: 'critic',
        roleLabel: 'Risk Critic',
        stance: 'Surface regressions',
        agentType: 'claude-code-sdk',
        model: 'sonnet',
        sessionName: 'deck_sub_s2',
      },
    ],
  };
}

describe('OpcDepartmentCouncilSummary & OpcCouncilSeatChips', () => {
  beforeEach(() => {
    __resetAdvisoryCouncilStoreForTests();
    __resetOpcCouncilHydrationCacheForTests();
    mockFetchCouncil.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it('hydrates once per key while online, deduplicates concurrent mounts, and survives unmount during in-flight fetch', async () => {
    let resolveFetch!: (val: unknown) => void;
    mockFetchCouncil.mockImplementationOnce(
      () => new Promise((resolve) => { resolveFetch = resolve; }),
    );

    const first = render(
      <OpcDepartmentCouncilSummary
        unitId="u_hq"
        serverId="srv-1"
        sessionName="deck_hq_brain"
        accountUserId="u1"
        isOnline
      />,
    );
    const second = render(
      <OpcDepartmentCouncilSummary
        unitId="u_hq"
        serverId="srv-1"
        sessionName="deck_hq_brain"
        accountUserId="u1"
        isOnline
      />,
    );

    expect(mockFetchCouncil).toHaveBeenCalledTimes(1);
    expect(mockFetchCouncil).toHaveBeenCalledWith('srv-1', 'deck_hq_brain', null);

    // Unmount first instance while request is still in-flight; second instance must still populate.
    first.unmount();
    resolveFetch({ ok: true, config: makeConfig(ADVISORY_COUNCIL_VOTE_VISIBILITY.BLIND) });

    await waitFor(() => {
      const box = second.getByTestId('opc-dept-council-u_hq');
      expect(box.getAttribute('data-visibility')).toBe('blind');
      expect(box.getAttribute('data-seat-count')).toBe('2');
      expect(box.textContent).toContain('Principal Architect');
      expect(box.textContent).toContain('gpt-6.2-sol');
      expect(box.textContent).toContain('Risk Critic');
      expect(box.textContent).toContain('sonnet');
      expect(box.textContent).toContain('opcHub.councilSummary.blindMode');
    });

    // External store update refreshes leaf reactively with zero refetch.
    setAdvisoryCouncilConfig('deck_hq_brain', makeConfig(ADVISORY_COUNCIL_VOTE_VISIBILITY.PUBLIC), {
      serverId: 'srv-1',
      accountUserId: 'u1',
    });
    await waitFor(() => {
      expect(second.getByTestId('opc-dept-council-u_hq').getAttribute('data-visibility')).toBe('public');
      expect(second.getByTestId('opc-dept-council-u_hq').textContent).toContain('opcHub.councilSummary.publicMode');
    });
    expect(mockFetchCouncil).toHaveBeenCalledTimes(1);
  });

  it('skips hydration when offline and hides summary when no valid seats exist', () => {
    const offline = render(
      <OpcDepartmentCouncilSummary
        unitId="u_off"
        serverId="srv-1"
        sessionName="deck_off_brain"
        accountUserId="u1"
        isOnline={false}
      />,
    );
    expect(mockFetchCouncil).not.toHaveBeenCalled();
    expect(offline.queryByTestId('opc-dept-council-u_off')).toBeNull();

    const empty = render(
      <OpcCouncilSeatChips
        config={{ ...makeConfig(), slots: [{ slotId: 'empty', roleKey: 'r', roleLabel: 'Empty', sessionName: '   ' }] }}
        testIdPrefix="opc-empty"
      />,
    );
    expect(empty.queryByTestId('opc-empty')).toBeNull();
  });

  it('keeps all 7 locales populated with councilSummary keys and updated 6 blueprint hq.identity entries', () => {
    const locales = [
      ['en', en],
      ['zh-CN', zhCN],
      ['zh-TW', zhTW],
      ['es', es],
      ['ru', ru],
      ['ja', ja],
      ['ko', ko],
    ] as const;
    const blueprints = [
      'foreignTradeSoho',
      'ecommerceStore',
      'contentMedia',
      'consultingAgency',
      'indieSaas',
      'generalOwner',
    ] as const;
    const summaryKeys = ['title', 'seatCount', 'blindMode', 'publicMode', 'active', 'empty', 'loading'] as const;

    for (const [name, dict] of locales) {
      const opcHub = (dict as { opcHub?: Record<string, unknown> }).opcHub ?? {};
      const councilSummary = opcHub.councilSummary as Record<string, string> | undefined;
      expect(councilSummary, `${name} missing opcHub.councilSummary`).toBeTruthy();
      for (const k of summaryKeys) {
        expect(typeof councilSummary?.[k] === 'string' && councilSummary[k].trim().length > 0, `${name} missing councilSummary.${k}`).toBe(true);
      }

      const orgUnits = (dict as { orgUnits?: Record<string, unknown> }).orgUnits ?? {};
      const bpRoot = (orgUnits.blueprints ?? {}) as Record<string, { nodes?: { hq?: { identity?: string } } }>;
      for (const bp of blueprints) {
        const idText = bpRoot[bp]?.nodes?.hq?.identity ?? '';
        expect(idText.trim().length, `${name} empty hq.identity for ${bp}`).toBeGreaterThan(20);
        // Ensure every blueprint's HQ identity mentions autonomous blind-vote council governance in its locale.
        expect(idText, `${name} ${bp} hq.identity missing blind-vote council wording`).toMatch(
          /(Advisory Council|参谋团|參謀團|Consejo Asesor|Совет.*советников|参謀団|참모단)/iu,
        );
      }
    }
  });
});
