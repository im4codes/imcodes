/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/preact';
import { h } from 'preact';

const toolPref = vi.hoisted(() => ({
  value: true as boolean | null,
  save: vi.fn(async (_value: boolean) => undefined),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (key === 'session.provider_quota_title') return `Quota: ${String(opts?.value ?? '')}`;
      return key;
    },
  }),
}));

vi.mock('../../src/cost-tracker.js', () => ({
  getSessionCost: () => 0,
  getWeeklyCost: () => 0,
  getMonthlyCost: () => 0,
  formatCost: (n: number) => `$${n.toFixed(2)}`,
}));

vi.mock('../../src/hooks/usePref.js', () => ({
  parseBooleanish: (raw: unknown) => (raw === true || raw === 'true' ? true : raw === false || raw === 'false' ? false : null),
  usePref: (key?: string) => ({
    value: key === 'show_tool_calls' ? toolPref.value : false,
    rawValue: key === 'show_tool_calls' ? toolPref.value : false,
    loaded: true,
    loading: false,
    stale: false,
    error: null,
    save: key === 'show_tool_calls' ? toolPref.save : vi.fn(async () => undefined),
    set: () => undefined,
    reload: async () => (key === 'show_tool_calls' ? toolPref.value : false),
  }),
}));

vi.mock('../../src/api/usage-summary.js', () => ({
  fetchUsageSummary: vi.fn(() => new Promise(() => undefined)),
}));

import {
  isCompactProviderQuotaAgent,
  ProviderQuotaLine,
  useProviderQuotaLabel,
} from '../../src/components/ProviderQuotaLine.js';
import { UsageFooter } from '../../src/components/UsageFooter.js';
import {
  AGY_SDK_PROVIDER_ID,
  PROVIDER_QUOTA_GROUP_ID,
  PROVIDER_QUOTA_GROUP_LABEL,
} from '@shared/agy-agent.js';
import {
  formatProviderQuotaTitle,
  type ProviderQuotaMeta,
} from '@shared/provider-quota.js';

describe('ProviderQuotaLine and UsageFooter grouped quota rendering', () => {
  afterEach(() => {
    cleanup();
  });

  const fixedNowMs = 1_717_038_000_000;
  const fixedNowSec = Math.floor(fixedNowMs / 1000);

  const geminiReset5hSec = fixedNowSec + 3 * 3600 + 10 * 60;
  const geminiReset7dSec = fixedNowSec + 5 * 86400 + 2 * 3600;
  const claudeReset5hSec = fixedNowSec + 1 * 3600 + 5 * 60;
  const claudeReset7dSec = fixedNowSec + 2 * 86400 + 3 * 3600;

  const groupedMeta: ProviderQuotaMeta = {
    groups: [
      {
        id: PROVIDER_QUOTA_GROUP_ID.GEMINI,
        label: PROVIDER_QUOTA_GROUP_LABEL.GEMINI,
        primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: geminiReset5hSec },
        secondary: { usedPercent: 4, windowDurationMins: 10_080, resetsAt: geminiReset7dSec },
      },
      {
        id: PROVIDER_QUOTA_GROUP_ID.CLAUDE_GPT,
        label: PROVIDER_QUOTA_GROUP_LABEL.CLAUDE_GPT,
        primary: { usedPercent: 80, windowDurationMins: 300, resetsAt: claudeReset5hSec },
        secondary: { usedPercent: 41, windowDurationMins: 10_080, resetsAt: claudeReset7dSec },
      },
    ],
  };

  it('isCompactProviderQuotaAgent recognizes AGY_SDK_PROVIDER_ID alongside codex and claude', () => {
    expect(isCompactProviderQuotaAgent(AGY_SDK_PROVIDER_ID)).toBe(true);
    expect(isCompactProviderQuotaAgent('agy-sdk')).toBe(true);
    expect(isCompactProviderQuotaAgent('codex')).toBe(true);
    expect(isCompactProviderQuotaAgent('codex-sdk')).toBe(true);
    expect(isCompactProviderQuotaAgent('claude-code-sdk')).toBe(true);
    expect(isCompactProviderQuotaAgent('grok-sdk')).toBe(true);
    expect(isCompactProviderQuotaAgent('muse-code-sdk')).toBe(true);
    expect(isCompactProviderQuotaAgent('gemini')).toBe(false);
    expect(isCompactProviderQuotaAgent('shell')).toBe(false);
    expect(isCompactProviderQuotaAgent('script')).toBe(false);
    expect(isCompactProviderQuotaAgent(undefined)).toBe(false);
    expect(isCompactProviderQuotaAgent(null)).toBe(false);
  });

  it('renders ProviderQuotaLine as a single text node and passes title attribute', () => {
    const text = 'Gemini 5h 12% 3h10m · 7d 4% 5d02h';
    const title = 'Gemini Full Detail Tooltip';
    const { container } = render(
      <ProviderQuotaLine text={text} className="session-usage-codex-line-grouped" title={title} />,
    );

    const span = container.querySelector('.session-usage-codex-line-compact');
    expect(span).toBeTruthy();
    expect(span?.classList.contains('session-usage-codex-line')).toBe(true);
    expect(span?.classList.contains('session-usage-codex-line-compact')).toBe(true);
    expect(span?.classList.contains('session-usage-codex-line-grouped')).toBe(true);
    expect(span?.getAttribute('title')).toBe(title);
    expect(span?.textContent).toBe(text);
    expect(span?.childNodes.length).toBe(1);
  });

  it('renders grouped quota for agy-sdk in UsageFooter on one row with title tooltip and ellipsis class', () => {
    const expectedTitle = formatProviderQuotaTitle(groupedMeta, fixedNowMs);
    const { container } = render(
      <UsageFooter
        usage={{
          inputTokens: 1000,
          cacheTokens: 500,
          contextWindow: 1_000_000,
          model: 'gemini-2.5-pro',
        }}
        sessionName="deck_test_agy"
        agentType={AGY_SDK_PROVIDER_ID}
        quotaMeta={groupedMeta}
        now={fixedNowMs}
      />,
    );

    const lineElements = container.querySelectorAll('.session-usage-codex-line-compact');
    expect(lineElements).toHaveLength(1);

    const quotaElement = lineElements[0] as HTMLElement;
    expect(quotaElement.textContent).toBe(
      'Gemini 5h 12% 3h10m · 7d 4% 5d02h | Claude/GPT 5h 80% 1h05m · 7d 41% 2d03h',
    );
    expect(quotaElement.classList.contains('session-usage-codex-line-grouped')).toBe(true);
    expect(quotaElement.getAttribute('title')).toBe(expectedTitle);
    expect(expectedTitle).toContain('\n');
  });

  it('keeps title attribute and grouped class absent for legacy non-grouped quota', () => {
    const legacyMeta: ProviderQuotaMeta = {
      primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: geminiReset5hSec },
    };

    const { container } = render(
      <UsageFooter
        usage={{
          inputTokens: 1000,
          cacheTokens: 500,
          contextWindow: 1_000_000,
          model: 'codex-model',
        }}
        sessionName="deck_test_legacy"
        agentType="codex-sdk"
        quotaMeta={legacyMeta}
        now={fixedNowMs}
      />,
    );

    const lineElements = container.querySelectorAll('.session-usage-codex-line-compact');
    expect(lineElements).toHaveLength(1);

    const quotaElement = lineElements[0] as HTMLElement;
    expect(quotaElement.classList.contains('session-usage-codex-line-grouped')).toBe(false);
    expect(quotaElement.getAttribute('title')).toBeNull();
  });

  it('does not render compact provider quota line for non-compact agents', () => {
    const { container } = render(
      <UsageFooter
        usage={{
          inputTokens: 1000,
          cacheTokens: 500,
          contextWindow: 1_000_000,
          model: 'gemini-pro',
        }}
        sessionName="deck_test_gemini"
        agentType="gemini"
        quotaMeta={groupedMeta}
        now={fixedNowMs}
      />,
    );

    const lineElements = container.querySelectorAll('.session-usage-codex-line-compact');
    expect(lineElements).toHaveLength(0);
  });

  it('omits decimals on mobile in useProviderQuotaLabel and UsageFooter for antigravity quota', () => {
    const agyMetaWithDecimals: ProviderQuotaMeta = {
      groups: [
        {
          id: PROVIDER_QUOTA_GROUP_ID.GEMINI,
          label: PROVIDER_QUOTA_GROUP_LABEL.GEMINI,
          primary: { usedPercent: 5.45, percentPrecision: 2, windowDurationMins: 300, resetsAt: geminiReset5hSec },
          secondary: { usedPercent: 12.00, percentPrecision: 2, windowDurationMins: 10_080, resetsAt: geminiReset7dSec },
        },
      ],
    };

    function QuotaLabelProbe({ isMobile, meta, fallback }: { isMobile?: boolean; meta?: ProviderQuotaMeta; fallback?: string }) {
      const label = useProviderQuotaLabel({ quotaLabel: fallback, quotaMeta: meta, now: fixedNowMs, isMobile });
      return <div data-testid="quota-label-output">{label}</div>;
    }

    // 1. Desktop keeps 2 decimal places
    const desktopRender = render(
      <QuotaLabelProbe isMobile={false} meta={agyMetaWithDecimals} />,
    );
    expect(desktopRender.getByTestId('quota-label-output').textContent).toBe(
      'Gemini 5h 5.45% 3h10m · 7d 12.00% 5d02h',
    );
    desktopRender.unmount();

    // 2. Mobile omits decimal places
    const mobileRender = render(
      <QuotaLabelProbe isMobile={true} meta={agyMetaWithDecimals} />,
    );
    expect(mobileRender.getByTestId('quota-label-output').textContent).toBe(
      'Gemini 5h 5% 3h10m · 7d 12% 5d02h',
    );
    mobileRender.unmount();

    // 3. Fallback string with decimals also has decimals stripped on mobile
    const fallbackMobileRender = render(
      <QuotaLabelProbe isMobile={true} fallback="Gemini 5h 5.45% 3h10m · 7d 12.00% 5d02h" />,
    );
    expect(fallbackMobileRender.getByTestId('quota-label-output').textContent).toBe(
      'Gemini 5h 5% 3h10m · 7d 12% 5d02h',
    );
    fallbackMobileRender.unmount();

    // 4. UsageFooter with isMobile={true} renders quota without decimals
    const footerMobile = render(
      <UsageFooter
        usage={{
          inputTokens: 1000,
          cacheTokens: 500,
          contextWindow: 1_000_000,
          model: 'gemini-2.5-pro',
        }}
        sessionName="deck_test_agy_mobile"
        agentType={AGY_SDK_PROVIDER_ID}
        quotaMeta={agyMetaWithDecimals}
        now={fixedNowMs}
        isMobile={true}
      />,
    );
    const lineElement = footerMobile.container.querySelector('.session-usage-codex-line-compact');
    expect(lineElement?.textContent).toBe('Gemini 5h 5% 3h10m · 7d 12% 5d02h');
    footerMobile.unmount();
  });

  it('updates mounted useProviderQuotaLabel on late native-host without resize while keeping real mobile and narrow desktop compact', async () => {
    const { NATIVE_HOST_EVENT } = await import('../../src/native-platform.js');
    const { act } = await import('preact/test-utils');
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true, getPlatform: () => 'ios' });
    vi.stubGlobal('__IMCODES_NATIVE_HOST__', undefined);
    vi.stubGlobal('navigator', {
      platform: 'iPad',
      userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)',
      maxTouchPoints: 0,
    });
    vi.stubGlobal('innerWidth', 1200);
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: q === '(pointer: coarse)',
      media: q,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));

    function QuotaProbe() {
      const label = useProviderQuotaLabel({ quotaLabel: '5h 12.34%' });
      return <span data-testid="late-host-quota">{label}</span>;
    }

    try {
      const view = render(<QuotaProbe />);
      expect(view.getByTestId('late-host-quota').textContent).toBe('5h 12%');

      // Late Mac host signal without dispatching window resize
      vi.stubGlobal('__IMCODES_NATIVE_HOST__', { isMacDesktop: true, pageZoomApplied: true, scaleMode: 'native-page-zoom' });
      await act(() => {
        window.dispatchEvent(new CustomEvent(NATIVE_HOST_EVENT));
      });
      expect(view.getByTestId('late-host-quota').textContent).toBe('5h 12.34%');

      // Negative control 1: narrow desktop window <= 720 remains compact
      vi.stubGlobal('innerWidth', 640);
      await act(() => {
        window.dispatchEvent(new Event('resize'));
      });
      expect(view.getByTestId('late-host-quota').textContent).toBe('5h 12%');

      // Negative control 2: real iOS mobile remains compact even at wide viewport
      vi.stubGlobal('innerWidth', 1200);
      vi.stubGlobal('__IMCODES_NATIVE_HOST__', { isMacDesktop: false, pageZoomApplied: false, scaleMode: 'none' });
      vi.stubGlobal('navigator', {
        platform: 'iPad',
        userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)',
        maxTouchPoints: 5,
      });
      await act(() => {
        window.dispatchEvent(new CustomEvent(NATIVE_HOST_EVENT));
      });
      expect(view.getByTestId('late-host-quota').textContent).toBe('5h 12%');

      view.unmount();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('hides expired quota windows in useProviderQuotaLabel without falling back to stale quotaLabel', () => {
    const expiredSec = Math.floor(fixedNowMs / 1000) - 60;
    const futureSec = Math.floor(fixedNowMs / 1000) + 5 * 86_400;
    function LabelProbe({ meta, label }: { meta: ProviderQuotaMeta; label: string }) {
      const value = useProviderQuotaLabel({ quotaLabel: label, quotaMeta: meta, now: fixedNowMs, isMobile: false });
      return <span data-testid="probe">{value ?? '__EMPTY__'}</span>;
    }

    const allExpired = render(
      <LabelProbe
        meta={{ primary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: expiredSec } }}
        label="7d 100% 11/20 21:54"
      />,
    );
    expect(allExpired.getByTestId('probe').textContent).toBe('__EMPTY__');
    allExpired.unmount();

    const partial = render(
      <LabelProbe
        meta={{
          primary: { usedPercent: 90, windowDurationMins: 300, resetsAt: expiredSec },
          secondary: { usedPercent: 33, windowDurationMins: 10_080, resetsAt: futureSec },
        }}
        label="5h 90% 0m · 7d 33% 5d00h"
      />,
    );
    expect(partial.getByTestId('probe').textContent).not.toContain('5h');
    expect(partial.getByTestId('probe').textContent).toContain('7d 33%');
  });
});
