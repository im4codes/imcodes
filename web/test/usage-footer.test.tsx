/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, screen, cleanup, fireEvent, waitFor } from '@testing-library/preact';
import { h } from 'preact';

const toolPref = vi.hoisted(() => ({
  value: true as boolean | null,
  loaded: true,
  error: null as unknown | null,
  save: vi.fn(async (_value: boolean) => undefined),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      const translations: Record<string, string> = {
        'session.state_idle': 'Agent idle — waiting for input',
        'session.state_running': 'Agent working...',
        'session.state_error': 'Session error',
        'session.state_error_detail': 'Error: {{error}}',
        'session.state_stop_requested': 'Stop requested',
        'transport_chat.streaming': 'Thinking...',
      };
      if (translations[key]) {
        return translations[key].replace(/\{\{(\w+)\}\}/g, (_, name) => String(opts?.[name] ?? ''));
      }
      if (key === 'session.provider_plan_title') return `Plan: ${String(opts?.value ?? '')}`;
      if (key === 'session.provider_quota_title') return `Quota: ${String(opts?.value ?? '')}`;
      if (key === 'session.provider_quota_usage_title') return `Quota usage: ${String(opts?.value ?? '')}`;
      if (key === 'session.provider_plan_free') return 'Free';
      if (key === 'session.provider_plan_paid') return 'Paid';
      if (key === 'session.provider_plan_byo') return 'BYO';
      if (key === 'chat.thinking_running') return `thinking ${String(opts?.sec ?? '')}`;
      return key;
    },
  }),
}));

vi.mock('../src/cost-tracker.js', () => ({
  getSessionCost: () => 0,
  getWeeklyCost: () => 0,
  getMonthlyCost: () => 0,
  formatCost: (n: number) => `$${n.toFixed(2)}`,
}));

vi.mock('../src/hooks/usePref.js', () => ({
  parseBooleanish: (raw: unknown) => (raw === true || raw === 'true' ? true : raw === false || raw === 'false' ? false : null),
  usePref: (key?: string) => ({
    value: key === 'show_tool_calls' ? toolPref.value : false,
    rawValue: key === 'show_tool_calls' ? toolPref.value : false,
    loaded: key === 'show_tool_calls' ? toolPref.loaded : true,
    loading: false,
    stale: false,
    error: key === 'show_tool_calls' ? toolPref.error : null,
    save: key === 'show_tool_calls' ? toolPref.save : vi.fn(async () => undefined),
    set: () => undefined,
    reload: async () => (key === 'show_tool_calls' ? toolPref.value : false),
  }),
}));

vi.mock('../src/api/usage-summary.js', () => ({
  fetchUsageSummary: vi.fn(() => new Promise(() => undefined)),
}));

import { UsageFooter } from '../src/components/UsageFooter.js';
import { USAGE_CONTEXT_WINDOW_SOURCES } from '@shared/usage-context-window.js';
import { getActiveStatusText, getActiveThinkingTs, getTailSessionStateInfo, hasActiveToolCall } from '../src/thinking-utils.js';
import { hasActiveTimelineTurn, hasPendingUserSend } from '../src/timeline-running.js';
import { getLatestTransportActivityDetail } from '../src/transport-activity-status.js';
import { resolveTimelineBackedSessionState } from '../src/session-live-status.js';

function expectRobotAvatar(root: ParentNode | null | undefined) {
  const avatar = root?.querySelector('.session-live-status-robot-avatar') as HTMLImageElement | null;
  expect(avatar).toBeTruthy();
  expect(avatar?.getAttribute('src')).toBe('/imcodes-robot-avatar.png');
  expect(avatar?.getAttribute('alt')).toBe('');
}

afterEach(() => {
  cleanup();
  toolPref.value = true;
  toolPref.loaded = true;
  toolPref.error = null;
  toolPref.save.mockClear();
});

describe('UsageFooter', () => {
  it('hides the execution-clone launcher and omits moved usage-stats and removed footer history-refresh buttons', () => {
    const onRunExecutionClones = vi.fn();
    const { container } = render(
      <UsageFooter
        usage={{ inputTokens: 1000, cacheTokens: 2000, contextWindow: 1_000_000 }}
        sessionName="deck_test_brain"
        onRunExecutionClones={onRunExecutionClones}
        runExecutionClonesTitle="Run clones"
        runExecutionClonesCount={3}
      />,
    );

    expect(screen.queryByLabelText('Run clones')).toBeNull();
    expect(container.querySelector('.shortcut-btn-execution-clones')).toBeNull();
    expect(container.querySelector('.shortcut-btn-session-usage')).toBeNull();
    expect(container.querySelector('.shortcut-btn-history-refresh')).toBeNull();
    expect(screen.queryByLabelText('sessionUsage.open')).toBeNull();
    expect(screen.queryByLabelText('chat.sync_history')).toBeNull();
    expect(document.body.querySelector('.session-usage-backdrop')).toBeNull();
    expect(onRunExecutionClones).not.toHaveBeenCalled();
  });

  it('keeps the robot status row visible without hosting the repo branch summary', () => {
    const { container } = render(
      <UsageFooter
        usage={{
          inputTokens: 1000,
          cacheTokens: 2000,
          contextWindow: 1_000_000,
          model: 'coder-model',
        }}
        sessionName="deck_test_brain"
        sessionState="running"
      />,
    );

    const footer = container.querySelector('.session-usage-footer') as HTMLDivElement;
    const ctxBar = container.querySelector('.session-ctx-bar');
    const metaRow = container.querySelector('.session-usage-meta');
    const statsRow = container.querySelector('.session-usage-stats');
    const liveStatus = container.querySelector('.session-live-status-inline.running');
    const children = Array.from(footer.children);

    expectRobotAvatar(liveStatus);
    expect(liveStatus?.textContent).toContain('⚙️');
    expect(liveStatus?.textContent).toContain('Agent working...');
    expect(container.querySelector('.session-repo-branch-summary')).toBeNull();
    expect(children.indexOf(ctxBar as Element)).toBeLessThan(children.indexOf(metaRow as Element));
    expect(metaRow?.contains(statsRow)).toBe(true);
  });

  it('hides internal transport activity reasons from the user-facing working status', () => {
    const { container } = render(
      <UsageFooter
        usage={{ inputTokens: 0, cacheTokens: 0, contextWindow: 0 }}
        sessionName="deck_test_brain"
        sessionState="running"
        transportActivityDetail="runtime_dispatch, act, provider_compaction"
      />,
    );

    const liveStatus = container.querySelector('.session-live-status-inline.running');
    expect(liveStatus?.textContent).toContain('Agent working...');
    expect(liveStatus?.textContent).not.toContain('runtime_dispatch');
    expect(liveStatus?.textContent).not.toContain('act');
    expect(liveStatus?.textContent).not.toContain('provider_compaction');
  });

  it('shows the concrete session error reason from the session summary', () => {
    const { container } = render(
      <UsageFooter
        usage={{ inputTokens: 0, cacheTokens: 0, contextWindow: 0 }}
        sessionName="deck_error_brain"
        sessionState="error"
        agentType="codex"
        sessionError="Restart loop detected: more than 3 restarts within 5 minutes"
      />,
    );

    const liveStatus = container.querySelector('.session-live-status-inline.error');
    expect(liveStatus?.textContent).toContain('Error: Restart loop detected: more than 3 restarts within 5 minutes');
  });

  it('briefly shows a compact burning effect when ctx usage changes', async () => {
    const { container, rerender } = render(
      <UsageFooter
        usage={{
          inputTokens: 1000,
          cacheTokens: 2000,
          contextWindow: 1_000_000,
          model: 'coder-model',
        }}
        sessionName="deck_test_brain"
      />,
    );

    expect(container.querySelector('.session-ctx-bar')?.className).not.toContain('is-burning');

    rerender(
      <UsageFooter
        usage={{
          inputTokens: 5000,
          cacheTokens: 3000,
          contextWindow: 1_000_000,
          model: 'coder-model',
        }}
        sessionName="deck_test_brain"
      />,
    );

    await waitFor(() => {
      expect(container.querySelector('.session-ctx-bar')?.className).toContain('is-burning');
    });
    const burn = container.querySelector('.session-ctx-burn') as HTMLElement | null;
    const edge = container.querySelector('.session-ctx-burn-edge') as HTMLElement | null;
    expect(burn).toBeTruthy();
    expect(burn?.style.width).toBe('0.8%');
    expect(edge).toBeTruthy();
    expect(edge?.style.left).toBe('0.8%');
  });

  it('moves the MiniMax ctx endpoint and cache segment from live stream usage', async () => {
    const usage = (inputTokens: number, cacheTokens: number) => ({
      inputTokens,
      cacheTokens,
      contextWindow: 1_000_000,
      contextWindowSource: USAGE_CONTEXT_WINDOW_SOURCES.PRESET,
      model: 'MiniMax-M3',
    });
    const { container, rerender } = render(
      <UsageFooter usage={usage(437_967, 0)} sessionName="deck_sub_minimax" />,
    );

    const input = () => container.querySelector('.session-ctx-input') as HTMLElement | null;
    const cache = () => container.querySelector('.session-ctx-cache') as HTMLElement | null;
    expect(input()?.style.width).toBe('43.7967%');
    expect(cache()?.style.width).toBe('0%');

    // Real MiniMax stream fixture: 5,063 uncached + 452,608 cache-read tokens.
    rerender(<UsageFooter usage={usage(5_063, 452_608)} sessionName="deck_sub_minimax" />);

    await waitFor(() => {
      expect(cache()?.style.width).toBe('45.2608%');
      expect(input()?.style.width).toBe('0.5063%');
      expect(input()?.style.left).toBe('45.2608%');
      expect((container.querySelector('.session-ctx-burn-edge') as HTMLElement | null)?.style.left).toBe('45.7671%');
    });
  });

  it('keeps the robot status visible for idle or unknown agent states', () => {
    const { container, rerender } = render(
      <UsageFooter
        usage={{
          inputTokens: 0,
          cacheTokens: 0,
          contextWindow: 0,
        }}
        sessionName="deck_test_brain"
      />,
    );

    let status = container.querySelector('.session-live-status-inline.idle') as HTMLSpanElement | null;
    expectRobotAvatar(status);
    expect(status?.textContent).toContain('💤');
    expect(status?.getAttribute('aria-label')).toContain('Agent idle');

    rerender(
      <UsageFooter
        usage={{
          inputTokens: 0,
          cacheTokens: 0,
          contextWindow: 0,
        }}
        sessionName="deck_test_brain"
        sessionState="stopped"
      />,
    );

    status = container.querySelector('.session-live-status-inline.idle') as HTMLSpanElement | null;
    expectRobotAvatar(status);
    expect(status?.textContent).toContain('💤');
    expect(status?.getAttribute('aria-label')).toContain('Agent idle');
  });

  it('defaults the tools/thinking toggle off when unset with no bubble and first click turns it on', () => {
    toolPref.value = null;

    const { container, unmount } = render(
      <UsageFooter
        usage={{
          inputTokens: 0,
          cacheTokens: 0,
          contextWindow: 1_000_000,
          model: 'coder-model',
        }}
        sessionName="deck_test_brain"
      />,
    );

    expect(container.querySelector('.shortcut-btn-tools-bubble')).toBeNull();
    const button = container.querySelector('.shortcut-btn-tools') as HTMLButtonElement | null;
    expect(button).toBeTruthy();
    expect(button?.className).not.toContain('is-on');
    expect(button?.className).not.toContain('is-undecided');
    expect(button?.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(button!);

    expect(toolPref.save).toHaveBeenCalledWith(true);
    unmount();

    toolPref.save.mockClear();
    toolPref.value = true;
    const onView = render(
      <UsageFooter
        usage={{
          inputTokens: 0,
          cacheTokens: 0,
          contextWindow: 1_000_000,
          model: 'coder-model',
        }}
        sessionName="deck_test_brain"
      />,
    );
    const onButton = onView.container.querySelector('.shortcut-btn-tools') as HTMLButtonElement | null;
    expect(onButton?.className).toContain('is-on');
    expect(onButton?.getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(onButton!);

    expect(toolPref.save).toHaveBeenCalledWith(false);
    onView.unmount();
  });

  it('does not render the retired manual memory-summary sync button', () => {
    const legacySyncProps = {
      onSyncMemorySummaries: vi.fn(),
      syncMemorySummariesBusy: false,
      syncMemorySummariesDisabled: false,
    };
    const { container } = render(
      <UsageFooter
        usage={{
          inputTokens: 0,
          cacheTokens: 0,
          contextWindow: 1_000_000,
          model: 'coder-model',
        }}
        sessionName="deck_test_brain"
        {...legacySyncProps}
      />,
    );

    expect(container.querySelector('.shortcut-btn-memory-sync')).toBeNull();
    expect(screen.queryByLabelText('chat.memory_summary_sync')).toBeNull();
    expect(legacySyncProps.onSyncMemorySummaries).not.toHaveBeenCalled();
  });

  it('keeps the robot idle when only stale thinking remains, and renders running states inline', () => {
    const { container, rerender } = render(
      <UsageFooter
        usage={{
          inputTokens: 0,
          cacheTokens: 0,
          contextWindow: 1_000_000,
          model: 'coder-model',
        }}
        sessionName="deck_test_brain"
        sessionState="idle"
        activeThinkingTs={Date.now() - 5_000}
      />,
    );

    const staleIdleStatus = container.querySelector('.session-live-status-inline.idle') as HTMLSpanElement | null;
    expectRobotAvatar(staleIdleStatus);
    expect(staleIdleStatus?.textContent).toContain('💤');
    expect(staleIdleStatus?.getAttribute('aria-label')).toBe('Agent idle — waiting for input');
    expect(container.querySelector('.session-live-status-inline.thinking')).toBeNull();

    rerender(
      <UsageFooter
        usage={{
          inputTokens: 0,
          cacheTokens: 0,
          contextWindow: 1_000_000,
          model: 'coder-model',
        }}
        sessionName="deck_test_brain"
        sessionState="running"
        activeThinkingTs={Date.now() - 5_000}
      />,
    );

    const runningStatus = container.querySelector('.session-live-status-inline') as HTMLSpanElement | null;
    expectRobotAvatar(runningStatus);
    expect(runningStatus?.textContent).toContain('💭');
    expect(runningStatus?.getAttribute('aria-label')).toContain('Thinking');
    expect(container.querySelector('.session-live-status-inline.thinking')).toBeTruthy();
    expect(container.querySelector('.session-live-status-inline.thinking .session-live-status-emoji.thought')).toBeTruthy();
    expect(container.querySelector('.session-live-status-text')?.textContent).toContain('thinking');

    rerender(
      <UsageFooter
        usage={{
          inputTokens: 0,
          cacheTokens: 0,
          contextWindow: 1_000_000,
          model: 'coder-model',
        }}
        sessionName="deck_test_brain"
        sessionState="running"
      />,
    );

    const plainRunningStatus = container.querySelector('.session-live-status-inline') as HTMLSpanElement | null;
    expectRobotAvatar(plainRunningStatus);
    expect(plainRunningStatus?.textContent).toContain('⚙️');
    expect(container.querySelector('.session-live-status-inline.running .session-live-status-emoji.gear')).toBeTruthy();
  });

  it('keeps the robot idle when only stale transport-turn evidence remains', () => {
    const { container } = render(
      <UsageFooter
        usage={{
          inputTokens: 0,
          cacheTokens: 0,
          contextWindow: 1_000_000,
          model: 'coder-model',
        }}
        sessionName="deck_test_brain"
        sessionState="idle"
        activeTimelineTurn={true}
      />,
    );

    const idleStatus = container.querySelector('.session-live-status-inline.idle') as HTMLSpanElement | null;
    expectRobotAvatar(idleStatus);
    expect(idleStatus?.textContent).toContain('💤');
    expect(idleStatus?.getAttribute('aria-label')).toBe('Agent idle — waiting for input');
    expect(container.querySelector('.session-live-status-inline.running')).toBeNull();
  });

  it('switches the robot to running immediately while an optimistic send is unresolved', () => {
    const { container } = render(
      <UsageFooter
        usage={{
          inputTokens: 0,
          cacheTokens: 0,
          contextWindow: 1_000_000,
          model: 'coder-model',
        }}
        sessionName="deck_test_brain"
        sessionState="idle"
        pendingUserSend={true}
      />,
    );

    expect(container.querySelector('.session-live-status-inline.running')).toBeTruthy();
    expect(container.querySelector('.session-live-status-inline.running .session-live-status-emoji.gear')).toBeTruthy();
    expect(container.querySelector('.session-live-status-inline.idle')).toBeNull();
  });

  it('keeps the robot running from authoritative session state even when timeline tail has settled', () => {
    const { container } = render(
      <UsageFooter
        usage={{
          inputTokens: 0,
          cacheTokens: 0,
          contextWindow: 1_000_000,
          model: 'coder-model',
        }}
        sessionName="deck_test_brain"
        sessionState="running"
        activeTimelineTurn={false}
      />,
    );

    expect(container.textContent ?? '').toContain('Agent working');
    expect(container.querySelector('.session-live-status-inline.running')).toBeTruthy();
    expect(container.querySelector('.session-live-status-inline.idle')).toBeNull();
  });

  it('shows tool-call icon when explicit running status text is present', () => {
    const { container } = render(
      <UsageFooter
        usage={{
          inputTokens: 0,
          cacheTokens: 0,
          contextWindow: 1_000_000,
          model: 'coder-model',
        }}
        sessionName="deck_test_brain"
        sessionState="running"
        statusText="Reading file..."
        activeToolCall={true}
      />,
    );

    expect((container.querySelector('.session-live-status-inline') as HTMLSpanElement | null)?.textContent).toContain('🔍');
    expect(container.querySelector('.session-live-status-inline.tool .session-live-status-emoji.tool')).toBeTruthy();
    expect(container.querySelector('.session-live-status-text')?.textContent).toBe('Reading file...');
    expect((container.querySelector('.session-live-status-inline') as HTMLSpanElement | null)?.getAttribute('aria-label')).toBe('Reading file...');
  });

  it('shows stop requested and cancelled feedback from the shared live status', () => {
    const { container, rerender } = render(
      <UsageFooter
        usage={{ inputTokens: 0, cacheTokens: 0, contextWindow: 1_000_000, model: 'coder-model' }}
        sessionName="deck_test_brain"
        sessionState="stopping"
      />,
    );

    expect(container.querySelector('.session-live-status-inline.stopping')).toBeTruthy();
    expect(container.textContent).toContain('Stop requested');

    rerender(
      <UsageFooter
        usage={{ inputTokens: 0, cacheTokens: 0, contextWindow: 1_000_000, model: 'coder-model' }}
        sessionName="deck_test_brain"
        sessionState="idle"
        sessionError="Turn cancelled by user stop"
      />,
    );

    expect(container.querySelector('.session-live-status-inline.cancelled')).toBeTruthy();
    expect(container.textContent).toContain('Error: Turn cancelled by user stop');
  });

  it('shows a waiting indicator when idle has an active supervision status', () => {
    const { container } = render(
      <UsageFooter
        usage={{
          inputTokens: 0,
          cacheTokens: 0,
          contextWindow: 1_000_000,
          model: 'coder-model',
        }}
        sessionName="deck_test_brain"
        sessionState="idle"
        statusText="Checking whether the task is complete..."
      />,
    );

    expect(container.querySelector('.session-live-status-inline.idle')).toBeNull();
    expect(container.querySelector('.session-live-status-inline.waiting')).toBeTruthy();
    expect(container.querySelector('.session-live-status-inline.waiting .session-live-status-emoji.wait')).toBeTruthy();
    expect(container.querySelector('.session-live-status-text')?.textContent).toBe('Checking whether the task is complete...');
  });

  it('shows a result indicator when idle has a supervised outcome status', () => {
    const { container } = render(
      <UsageFooter
        usage={{
          inputTokens: 0,
          cacheTokens: 0,
          contextWindow: 1_000_000,
          model: 'coder-model',
        }}
        sessionName="deck_test_brain"
        sessionState="idle"
        statusText="Supervised: task looks complete."
      />,
    );

    expect(container.querySelector('.session-live-status-inline.result')).toBeTruthy();
    expect(container.querySelector('.session-live-status-inline.result .session-live-status-emoji.result')).toBeTruthy();
    expect(container.querySelector('.session-live-status-text')?.textContent).toBe('Supervised: task looks complete.');
  });

  it('renders explicit quota label inline in the ctx footer', () => {
    const { container } = render(
      <UsageFooter
        usage={{
          inputTokens: 2000,
          cacheTokens: 1000,
          contextWindow: 1_000_000,
          model: 'coder-model',
        }}
        sessionName="deck_test_brain"
        agentType="codex-sdk"
        modelOverride="gpt-5"
        planLabel="Free"
        quotaLabel="5h 43% 2h03m 4/6 14:40 · 7d 34% 1d04h 4/8 15:48"
      />,
    );

    expect(screen.getByText('gpt-5')).toBeDefined();
    expect(screen.getByText(/5h 43% 2h03m 4\/6 14:40/)).toBeDefined();
    expect(screen.getByText(/7d 34% 1d04h 4\/8 15:48/)).toBeDefined();
    const quotaLines = container.querySelectorAll('.session-usage-codex-line-compact');
    expect(quotaLines).toHaveLength(1);
    expect(quotaLines[0]?.textContent).toBe('5h 43% 2h03m 4/6 14:40 · 7d 34% 1d04h 4/8 15:48');
  });

  it('does not render stale codexStatus data when no explicit quota label is present', () => {
    render(
      <UsageFooter
        usage={{
          inputTokens: 2000,
          cacheTokens: 1000,
          contextWindow: 1_000_000,
          model: 'coder-model',
          codexStatus: {
            capturedAt: 1,
            fiveHourLeftPercent: 43,
            fiveHourResetAt: '4/6 14:40',
            weeklyLeftPercent: 34,
            weeklyResetAt: '4/8 15:48',
          },
        }}
        sessionName="deck_test_brain"
        agentType="codex"
        modelOverride="gpt-5"
      />,
    );

    expect(screen.getByText('gpt-5')).toBeDefined();
    expect(screen.queryByText(/5h 43% 4\/6 14:40/)).toBeNull();
    expect(screen.queryByText(/7d 34% 4\/8 15:48/)).toBeNull();
  });

  it('recomputes codex quota countdown from quotaMeta', () => {
    const { container } = render(
      <UsageFooter
        usage={{
          inputTokens: 2000,
          cacheTokens: 1000,
          contextWindow: 1_000_000,
          model: 'coder-model',
        }}
        sessionName="deck_test_brain"
        agentType="codex-sdk"
        modelOverride="gpt-5"
        quotaLabel="stale quota text"
        quotaMeta={{
          primary: {
            usedPercent: 43,
            windowDurationMins: 300,
            resetsAt: Math.floor((2 * 60_000 + 15_000) / 1000),
          },
          secondary: {
            usedPercent: 34,
            windowDurationMins: 7 * 24 * 60,
            resetsAt: Math.floor((26 * 60 * 60_000) / 1000),
          },
        }}
        now={0}
      />,
    );

    expect(screen.queryByText('stale quota text')).toBeNull();
    expect(screen.getByText(/5h 43% 2m/)).toBeDefined();
    expect(screen.getByText(/7d 34% 1d02h/)).toBeDefined();
    expect(container.querySelectorAll('.session-usage-codex-line-compact')).toHaveLength(1);
  });

  it('renders a codex 7d-only quota beside the reset-credit badge', () => {
    const { container } = render(
      <UsageFooter
        usage={{
          inputTokens: 190_000,
          cacheTokens: 0,
          contextWindow: 258_400,
          model: 'gpt-5.6-terra',
        }}
        sessionName="deck_jdzj_brain"
        agentType="codex-sdk"
        quotaLabel="7d 55% 5d05h 9/26 18:39"
        quotaMeta={{
          primary: {
            usedPercent: 55,
            windowDurationMins: 7 * 24 * 60,
            resetsAt: 1_790_419_157,
          },
        }}
        now={1_789_979_157_000}
        wsClient={{} as never}
      />,
    );

    expect(container.querySelector('.codex-credits-trigger')).toBeTruthy();
    expect(screen.getByText(/7d 55%/)).toBeDefined();
    expect(container.querySelectorAll('.session-usage-codex-line-compact')).toHaveLength(1);
  });

  it('hides a 7d-only quota once its reset timestamp has elapsed', () => {
    const { rerender } = render(
      <UsageFooter
        usage={{ inputTokens: 190_000, cacheTokens: 0, contextWindow: 258_400 }}
        sessionName="deck_jdzj_brain"
        agentType="codex-sdk"
        quotaLabel="7d 55% stale"
        quotaMeta={{
          secondary: { usedPercent: 55, windowDurationMins: 10_080, resetsAt: 1_700_000_000 },
        }}
        now={1_800_000_000_000}
      />,
    );

    expect(screen.queryByText(/7d 55%/)).toBeNull();

    // Still renders while the reset timestamp is in the future.
    rerender(
      <UsageFooter
        usage={{ inputTokens: 190_000, cacheTokens: 0, contextWindow: 258_400 }}
        sessionName="deck_jdzj_brain"
        agentType="codex-sdk"
        quotaMeta={{
          secondary: { usedPercent: 55, windowDurationMins: 10_080, resetsAt: 1_800_003_600 },
        }}
        now={1_800_000_000_000}
      />,
    );
    expect(screen.getByText(/7d 55%/)).toBeDefined();
  });

  it('uses provider-sourced context window before model-family inference', () => {
    const { container } = render(
      <UsageFooter
        usage={{
          inputTokens: 100_000,
          cacheTokens: 0,
          contextWindow: 258_400,
          contextWindowSource: USAGE_CONTEXT_WINDOW_SOURCES.PROVIDER,
          model: 'gpt-5.4-mini',
        }}
        sessionName="deck_test_brain"
      />,
    );

    expect(container.querySelector('.session-usage-footer')?.getAttribute('title')).toContain('Context: 100k / 258k (39%)');
  });

  it('uses a preset-sourced 1M window before model-family inference', () => {
    const { container } = render(
      <UsageFooter
        usage={{
          inputTokens: 100_000,
          cacheTokens: 0,
          contextWindow: 1_000_000,
          contextWindowSource: USAGE_CONTEXT_WINDOW_SOURCES.PRESET,
          model: 'claude-haiku-4-5',
        }}
        sessionName="deck_test_brain"
      />,
    );

    expect(container.querySelector('.session-usage-footer')?.getAttribute('title')).toContain('Context: 100k / 1M (10%)');
  });

  it('honors Codex provider effective GPT-5.5 context window', () => {
    const { container } = render(
      <UsageFooter
        usage={{
          inputTokens: 100_000,
          cacheTokens: 0,
          contextWindow: 258_400,
          contextWindowSource: USAGE_CONTEXT_WINDOW_SOURCES.PROVIDER,
          model: 'gpt-5.5',
        }}
        sessionName="deck_test_brain"
      />,
    );

    expect(container.querySelector('.session-usage-footer')?.getAttribute('title')).toContain('Context: 100k / 258k (39%)');
  });

  it('honors provider-reported 1M GPT-5.5 context window', () => {
    const { container } = render(
      <UsageFooter
        usage={{
          inputTokens: 100_000,
          cacheTokens: 0,
          contextWindow: 1_000_000,
          contextWindowSource: USAGE_CONTEXT_WINDOW_SOURCES.PROVIDER,
          model: 'gpt-5.5',
        }}
        sessionName="deck_test_brain"
      />,
    );

    expect(container.querySelector('.session-usage-footer')?.getAttribute('title')).toContain('Context: 100k / 1M (10%)');
  });

  it('keeps the ctx meter visible at zero usage when the model is known', () => {
    const { container } = render(
      <UsageFooter
        usage={{
          inputTokens: 0,
          cacheTokens: 0,
          contextWindow: 0,
        }}
        sessionName="deck_test_brain"
        agentType="codex-sdk"
        modelOverride="gpt-5.5"
      />,
    );

    expect(container.querySelector('.session-ctx-bar')).toBeTruthy();
    expect(screen.getByText('gpt-5.5')).toBeDefined();
    expect(screen.getByText('0 / 922k (0.0%)')).toBeDefined();
    expect(container.querySelector('.session-usage-footer')?.getAttribute('title')).toContain('Context: 0 / 922k (0.0%)');
  });

  it('displays the last two segments for multi-segment Gemini models and keeps full ID in tooltip', () => {
    const { container } = render(
      <UsageFooter
        usage={{
          inputTokens: 10_000,
          cacheTokens: 0,
          contextWindow: 1_000_000,
          model: 'gemini-4-hydrogen-high',
        }}
        sessionName="deck_test_agy"
        agentType="agy-sdk"
        modelOverride="gemini-4-hydrogen-high"
      />,
    );

    const modelEl = container.querySelector('.session-usage-model');
    expect(modelEl?.textContent).toBe('hydrogen-high');
    expect(modelEl?.getAttribute('title')).toBe('gemini-4-hydrogen-high');
    expect(container.querySelector('.session-usage-footer')?.getAttribute('title')).toContain('gemini-4-hydrogen-high');
  });

  it('keeps newly switched multi-segment model ahead of older versioned usage.model', () => {
    const { container } = render(
      <UsageFooter
        usage={{
          inputTokens: 100_000,
          cacheTokens: 0,
          contextWindow: 1_000_000,
          model: 'gemini-2.5-pro',
        }}
        sessionName="deck_test_agy_switch"
        agentType="agy-sdk"
        modelOverride="gemini-4-hydrogen-high"
      />,
    );

    const modelEl = container.querySelector('.session-usage-model');
    expect(modelEl?.textContent).toBe('hydrogen-high');
    expect(modelEl?.getAttribute('title')).toBe('gemini-4-hydrogen-high · gemini-2.5-pro');
    const footerTitle = container.querySelector('.session-usage-footer')?.getAttribute('title');
    expect(footerTitle).toContain('gemini-4-hydrogen-high');
    expect(footerTitle).toContain('Context: 100k / 1M (10%)');
  });

  // ── Shell / script sessions are not "agents" ────────────────────────────────
  //
  // Regression: shell + script terminals fired session.state(running) on any
  // raw bytes (idle detection runs without a structured watcher), and the
  // footer used `sessionState === 'running'` as the only check to render
  // "Agent working..." That wording was wrong for a plain shell — running
  // `top` or `tail -f` should not look like an AI is busy. Suppress the
  // live-status UI entirely for these session types.

  it('does NOT show "Agent working..." for shell sessions even when sessionState=running', () => {
    const { container } = render(
      <UsageFooter
        usage={{ inputTokens: 0, cacheTokens: 0, contextWindow: 0 }}
        sessionName="deck_shell_brain"
        sessionState="running"
        agentType="shell"
      />,
    );
    expect(container.querySelector('.session-live-status-inline')).toBeNull();
    expect(container.textContent ?? '').not.toContain('Agent working');
  });

  it('does NOT show "Agent working..." for script sessions even when sessionState=running', () => {
    const { container } = render(
      <UsageFooter
        usage={{ inputTokens: 0, cacheTokens: 0, contextWindow: 0 }}
        sessionName="deck_script_brain"
        sessionState="running"
        agentType="script"
      />,
    );
    expect(container.querySelector('.session-live-status-inline')).toBeNull();
    expect(container.textContent ?? '').not.toContain('Agent working');
  });

  it('does NOT show idle agent text for shell sessions', () => {
    const { container } = render(
      <UsageFooter
        usage={{ inputTokens: 0, cacheTokens: 0, contextWindow: 0 }}
        sessionName="deck_shell_brain"
        sessionState="idle"
        agentType="shell"
      />,
    );
    expect(container.textContent ?? '').not.toContain('Agent idle');
  });

  it('renders Running background task in real UsageFooter for post-complete background_monitor sequence, and yields to foreground activity, explicit clear, and idle', () => {
    const renderFromTimeline = (events: Array<{ type: string; ts?: number; payload?: Record<string, unknown> }>, opts?: { sessionState?: string; passTransportDetail?: boolean }) => {
      const statusText = getActiveStatusText(events);
      const activeThinkingTs = getActiveThinkingTs(events as any);
      const activeToolCall = hasActiveToolCall(events);
      const activeTimelineTurn = hasActiveTimelineTurn(events as any);
      const pendingUserSend = hasPendingUserSend(events as any);
      const transportActivityDetail = opts?.passTransportDetail === false ? undefined : getLatestTransportActivityDetail(events as any);
      const tailInfo = getTailSessionStateInfo(events);
      const liveState = resolveTimelineBackedSessionState({
        timelineState: tailInfo.state,
        sessionState: opts?.sessionState ?? 'running',
        activeThinking: !!activeThinkingTs,
        activeToolCall,
        activeTransportTurn: activeTimelineTurn,
        timelineStateTs: tailInfo.ts,
        timelineLastEventTs: events.at(-1)?.ts ?? null,
      });
      return render(
        <UsageFooter
          usage={{ inputTokens: 100, cacheTokens: 0, contextWindow: 1_000_000 }}
          sessionName="deck_test_bg_footer"
          agentType="agy-sdk"
          sessionState={liveState}
          statusText={statusText}
          activeThinkingTs={activeThinkingTs}
          activeToolCall={activeToolCall}
          activeTimelineTurn={activeTimelineTurn}
          pendingUserSend={pendingUserSend}
          transportActivityDetail={transportActivityDetail}
          now={10_000}
        />,
      );
    };

    // 1) Real ORD 5513..5517 tail: assistant.text -> agent.status('Running background task') -> usage.update -> session.state(running, background_monitor)
    const bgEvents = [
      { type: 'assistant.text', ts: 1000, payload: { text: 'final reply' } },
      { type: 'agent.status', ts: 1001, payload: { status: 'waiting', label: 'Running background task' } },
      { type: 'usage.update', ts: 1002, payload: { inputTokens: 100 } },
      { type: 'session.state', ts: 1003, payload: { state: 'running', blockingWorkCount: 0, activeWorkCount: 1, activeToolCount: 0, busyReasons: ['background_monitor'] } },
    ];
    const fullView = renderFromTimeline(bgEvents, { passTransportDetail: true });
    expect(fullView.container.querySelector('.session-live-status-text')?.textContent).toBe('Running background task');
    expect(fullView.container.querySelector('.session-live-status-inline.waiting')).toBeTruthy();
    fullView.unmount();

    // Pinned-panel path (omits transportActivityDetail) also displays Running background task.
    const pinnedView = renderFromTimeline(bgEvents, { passTransportDetail: false });
    expect(pinnedView.container.querySelector('.session-live-status-text')?.textContent).toBe('Running background task');
    pinnedView.unmount();

    // 2) Negative control: new foreground user prompt + thinking overrides back to thinking/working, never stale background text.
    const nextTurnView = renderFromTimeline([
      ...bgEvents,
      { type: 'user.message', ts: 2000, payload: { text: 'next prompt' } },
      { type: 'assistant.thinking', ts: 2001, payload: { text: 'reasoning' } },
      { type: 'session.state', ts: 2002, payload: { state: 'running', blockingWorkCount: 1, activeWorkCount: 2, busyReasons: ['runtime_dispatch', 'background_monitor'] } },
    ]);
    expect(nextTurnView.container.querySelector('.session-live-status-text')?.textContent).toContain('thinking');
    expect(nextTurnView.container.querySelector('.session-live-status-text')?.textContent).not.toBe('Running background task');
    nextTurnView.unmount();

    // 3) Negative control: tool.result + runtime_dispatch running does not show stale tool label or background label.
    const toolDoneView = renderFromTimeline([
      { type: 'tool.call', ts: 3000, payload: { tool: 'Read' } },
      { type: 'agent.status', ts: 3001, payload: { label: 'Reading file...' } },
      { type: 'tool.result', ts: 3002, payload: { ok: true } },
      { type: 'session.state', ts: 3003, payload: { state: 'running', blockingWorkCount: 1, busyReasons: ['runtime_dispatch'] } },
    ]);
    expect(toolDoneView.container.querySelector('.session-live-status-text')?.textContent).toBe('Agent working...');
    toolDoneView.unmount();

    // 4) Negative control: explicit agent.status({ label: null }) clear preserves working/non-background state rather than leaking label.
    const explicitClearView = renderFromTimeline([
      { type: 'agent.status', ts: 4000, payload: { label: null } },
      { type: 'usage.update', ts: 4001, payload: { inputTokens: 100 } },
      { type: 'session.state', ts: 4002, payload: { state: 'running', blockingWorkCount: 0, activeWorkCount: 1, busyReasons: ['background_monitor'] } },
    ]);
    expect(explicitClearView.container.querySelector('.session-live-status-text')?.textContent).toBe('Agent working...');
    explicitClearView.unmount();

    // 5) Negative control: session.state(idle) clears background status immediately.
    const idleView = renderFromTimeline([
      ...bgEvents,
      { type: 'session.state', ts: 5000, payload: { state: 'idle' } },
    ], { sessionState: 'idle' });
    const idleInline = idleView.container.querySelector('.session-live-status-inline.idle');
    expect(idleInline).toBeTruthy();
    expect(idleInline?.getAttribute('aria-label')).toBe('Agent idle — waiting for input');
    expect(idleView.container.querySelector('.session-live-status-text')).toBeNull();
  });

  it('keeps the tools toggle off with no pick-view prompt both on 502 load failure and when genuinely unset', () => {
    const sampleUsage = {
      inputTokens: 100,
      cacheTokens: 0,
      contextWindow: 200_000,
      contextWindowSource: USAGE_CONTEXT_WINDOW_SOURCES.PRESET,
      model: 'claude-sonnet',
    };
    // Transient 502/network error keeps loaded:false, value:null -> OFF, no bubble.
    toolPref.value = null;
    toolPref.loaded = false;
    toolPref.error = new Error('API 502');
    const failedView = render(
      <UsageFooter
        usage={sampleUsage}
        sessionName="deck_test_brain"
        sessionState="idle"
        agentType="claude-code"
      />,
    );
    expect(failedView.container.textContent).not.toContain('chat.tool_calls_choose_prompt');
    expect(failedView.container.querySelector('.shortcut-btn-tools-bubble')).toBeNull();
    expect(failedView.container.querySelector('.shortcut-btn-tools')?.getAttribute('aria-pressed')).toBe('false');
    failedView.unmount();

    // Genuine 200 { value: null } sets loaded:true, value:null -> still OFF, no bubble/prompt.
    toolPref.value = null;
    toolPref.loaded = true;
    toolPref.error = null;
    const unsetView = render(
      <UsageFooter
        usage={sampleUsage}
        sessionName="deck_test_brain"
        sessionState="idle"
        agentType="claude-code"
      />,
    );
    expect(unsetView.container.textContent).not.toContain('chat.tool_calls_choose_prompt');
    expect(unsetView.container.querySelector('.shortcut-btn-tools-bubble')).toBeNull();
    expect(unsetView.container.querySelector('.shortcut-btn-tools')?.className).not.toContain('is-on');
    expect(unsetView.container.querySelector('.shortcut-btn-tools')?.className).not.toContain('is-undecided');
    expect(unsetView.container.querySelector('.shortcut-btn-tools')?.getAttribute('aria-pressed')).toBe('false');
    unsetView.unmount();
  });

  it('ticks thinking seconds strictly inside LiveThinkingStatusText without re-rendering UsageFooter, stops when visible=false, and respects explicit now override', async () => {
    vi.useFakeTimers();
    const debugRoot = window as unknown as {
      __imcodesRenderDebug?: { enabled?: boolean; renders?: Record<string, Record<string, number>> };
    };
    const prevDebug = debugRoot.__imcodesRenderDebug;
    debugRoot.__imcodesRenderDebug = { enabled: true, renders: {} };
    try {
      const startTs = new Date(2026, 4, 12, 7, 8, 9).getTime();
      vi.setSystemTime(startTs + 5_000);
      const usage = {
        inputTokens: 100,
        cacheTokens: 0,
        contextWindow: 100_000,
        model: 'coder-model',
      };
      const getFooterRenderCount = () => Object.values(debugRoot.__imcodesRenderDebug?.renders?.UsageFooter ?? {})
        .reduce((sum, n) => sum + n, 0);

      const { container, rerender } = render(
        <UsageFooter
          usage={usage}
          sessionName="deck_test_brain"
          sessionState="running"
          activeThinkingTs={startTs}
          visible={true}
        />,
      );

      const statusTextEl = container.querySelector('.session-live-status-text') as HTMLElement | null;
      const secLeafEl = container.querySelector('.session-live-status-thinking-sec') as HTMLElement | null;
      expect(statusTextEl?.textContent).toBe('thinking 5');
      expect(secLeafEl?.textContent).toBe('5');
      expect(container.querySelector('.session-live-status-inline')?.getAttribute('aria-label')).toBe('Thinking...');
      const rendersAfterMount = getFooterRenderCount();
      expect(rendersAfterMount).toBeGreaterThanOrEqual(1);

      const mutations: MutationRecord[] = [];
      const observer = new MutationObserver((records) => {
        mutations.push(...records);
      });
      observer.observe(statusTextEl!, { childList: true, characterData: true, attributes: true, subtree: true });
      observer.takeRecords();

      await act(async () => {
        vi.advanceTimersByTime(3_000);
      });

      const drained = observer.takeRecords();
      observer.disconnect();
      const allMutations = [...mutations, ...drained];

      expect(statusTextEl?.textContent).toBe('thinking 8');
      expect(secLeafEl?.textContent).toBe('8');
      expect(getFooterRenderCount()).toBe(rendersAfterMount);
      expect(allMutations.length).toBeGreaterThan(0);
      for (const rec of allMutations) {
        const owner = rec.target.nodeType === Node.TEXT_NODE ? rec.target.parentElement : rec.target;
        expect(owner === secLeafEl || secLeafEl!.contains(owner)).toBe(true);
      }

      // When hidden, ticker stops updating and UsageFooter does not re-render on subsequent ticks.
      rerender(
        <UsageFooter
          usage={usage}
          sessionName="deck_test_brain"
          sessionState="running"
          activeThinkingTs={startTs}
          visible={false}
        />,
      );
      const frozenText = container.querySelector('.session-live-status-text')?.textContent;
      const rendersWhenHidden = getFooterRenderCount();

      await act(async () => {
        vi.advanceTimersByTime(5_000);
      });

      expect(container.querySelector('.session-live-status-text')?.textContent).toBe(frozenText);
      expect(getFooterRenderCount()).toBe(rendersWhenHidden);

      // Explicit now override stays deterministic with zero live ticker advancement.
      rerender(
        <UsageFooter
          usage={usage}
          sessionName="deck_test_brain"
          sessionState="running"
          activeThinkingTs={startTs}
          visible={true}
          now={startTs + 42_000}
        />,
      );
      expect(container.querySelector('.session-live-status-text')?.textContent).toBe('thinking 42');
      expect(container.querySelector('.session-live-status-inline')?.getAttribute('aria-label')).toBe('thinking 42');
      const rendersWithOverride = getFooterRenderCount();

      await act(async () => {
        vi.advanceTimersByTime(5_000);
      });

      expect(container.querySelector('.session-live-status-text')?.textContent).toBe('thinking 42');
      expect(getFooterRenderCount()).toBe(rendersWithOverride);

      // Digit rollover (99999 -> 100000 -> 100001): width expands strictly once on digit jump, then stays constant.
      // (This test mock formats chat.thinking_running as `thinking ${sec}` with no trailing 's'.)
      rerender(
        <UsageFooter
          usage={usage}
          sessionName="deck_test_brain"
          sessionState="running"
          activeThinkingTs={startTs}
          visible={true}
          now={startTs + 99_999_000}
        />,
      );
      const rolloverLeaf = container.querySelector('.session-live-status-thinking-sec') as HTMLElement;
      expect(rolloverLeaf.textContent).toBe('99999');
      expect(rolloverLeaf.style.width).toBe('');

      rerender(
        <UsageFooter
          usage={usage}
          sessionName="deck_test_brain"
          sessionState="running"
          activeThinkingTs={startTs}
          visible={true}
          now={startTs + 100_000_000}
        />,
      );
      expect(rolloverLeaf.textContent).toBe('100000');
      expect(rolloverLeaf.style.width).toBe('7ch');

      rerender(
        <UsageFooter
          usage={usage}
          sessionName="deck_test_brain"
          sessionState="running"
          activeThinkingTs={startTs}
          visible={true}
          now={startTs + 100_001_000}
        />,
      );
      expect(rolloverLeaf.textContent).toBe('100001');
      expect(rolloverLeaf.style.width).toBe('7ch');

      rerender(
        <UsageFooter
          usage={usage}
          sessionName="deck_test_brain"
          sessionState="running"
          activeThinkingTs={startTs}
          visible={true}
          now={startTs + 1_234_567_000}
        />,
      );
      expect(rolloverLeaf.textContent).toBe('1234567');
      expect(rolloverLeaf.style.width).toBe('8.5ch');
    } finally {
      debugRoot.__imcodesRenderDebug = prevDebug;
      vi.useRealTimers();
    }
  });
});
